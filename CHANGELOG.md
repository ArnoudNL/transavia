# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**This software is in beta.** It parses rosters heuristically and its totals
should be checked against the printed roster before being relied on. Version
numbers stay below `1.0.0` until the parser has been verified against every
roster format in use.

The service worker cache version (`VERSION` in `sw.js`) is bumped with every
release so installed copies pick the release up; it is listed against each
entry below.

## [0.19.0-beta] — 2026-12-27 · sw v23

### Added
- **UTC or local time**, one switch in the header for every list and panel. Local
  is the clock at the airport concerned; `+1` marks a time that falls on the next
  day. Exports stay in UTC.
- **Hotels** from the roster's Hotels section, shown with the day, in the flight
  panel and under Hours, and found by the Flights search. They were read but never
  kept before, so rosters have to be imported again once. Backups include them.

### Fixed
- Flight, duty and hours lines are no longer cut off on a phone; they wrap.

## [0.18.0-beta] — 2026-12-27 · sw v22

### Added
- **A Back button in the panels**, naming where it leads. From a flight it returns
  to its route, and from there to the list the route was chosen from, at the same
  place in that list.

### Changed
- Every control that adds or changes something is magenta: note markers, import,
  export, rename and overlap. A filled note marker means there are notes. Deleting
  stays red; buttons that only show, close or go back stay navy.

## [0.17.0-beta] — 2026-12-27 · sw v21

### Added
- **The Notes bar suggests flights and duties while typing**, so a note can be
  added from there. Part of a flight number is enough: 662 finds HV6623 and HV2662.
- Notes can be read, added and edited on the details of a flight.

### Changed
- The map's year slider picks a first and last year, or a single year. It always
  started at the earliest year before. The play button is gone.

### Fixed
- An open panel now shows a note as soon as it is saved or deleted.
- **Deleting left the last import report on the Data tab**, so the data looked as
  if it were still there. The report, filters and any open panel are cleared too.
- A ground duty without notes offered "Add another note"; it now says "Add a note".

## [0.16.0-beta] — 2026-12-27 · sw v20

### Added
- **Back up everything.** One file on the Data tab holds flights, ground duties,
  people, notes, merged names and duty-code choices. Choosing it under Import
  restores all of it, and adds to what is on the device without removing anything.
- **Hours against the EASA limits.** Hours has a Limits tab with flight time over
  28 days, the calendar year and 12 calendar months, and duty time over 7, 14 and
  28 days, each with the highest on record. A guide, not a legal check.
- **A year slider on the map**, with a play button that builds the network up
  year by year.

### Changed
- The map opens framed on your own airports. Route lines are thinner, and airport
  labels take a free spot instead of overlapping. The colours are unchanged.
- Roster CSV, TXT and HTML exports also carry the roster owner and passive legs.

### Fixed
- **Roster exports did not import again.** CSV, TXT and HTML gave no flights at
  all, and JSON lost flight numbers, ground duties and the spelling of names.
  JSON exports made by earlier versions now restore in full as well.
- A notes JSON over 4 KB was taken for a roster and rejected.
- Importing rosters and notes together kept only the notes' report.

## [0.15.1-beta] — 2026-12-27 · sw v19

### Fixed
- **Online map tiles showed "API KEY REQUIRED".** CARTO no longer serves its
  tiles without a key. They now come from OpenStreetMap, which needs none, and
  are muted so the routes still stand out.

### Changed
- The service worker no longer keeps its own copy of map tiles; the browser's
  cache does that, following OpenStreetMap's tile policy. Tiles saved by earlier
  versions are removed on update. Offline, use the bundled vector map.

## [0.15.0-beta] — 2026-08-02 · sw v18

### Changed
- **The import report reads top-down from the file to what came of it.** Each
  imported roster now names the file, then whose roster it is and the period it
  covers as `01-01-2022 → 31-12-2022`, then the legs and ground duties, then the
  crew rows and the people they resolved to, then how many notes found their
  activity.
- Notes matched during an import are reported for the file they matched against
  rather than as a separate closing line.

### Removed
- "Closed airports resolved" from the import report. Retired codes such as `TXL`
  have been in the airport table since 0.4.0-beta and are mapped like any other,
  so there is nothing there for the reader to act on. The report is for problems
  now: codes missing from the airport table, and rows the parser could not read.

## [0.14.2-beta] — 2026-08-02 · sw v17

### Fixed
- **A second, one-line text file came out alongside every export.** The export
  was shared with a `title` next to the file; iOS treats that string as another
  thing worth sharing, so Save to Files wrote it out as its own document — a
  31-byte `tekst.txt` containing nothing but the export's filename. The share
  now carries the file and nothing else. The file already knows its own name,
  so the title was never doing any work.

## [0.14.1-beta] — 2026-08-02 · sw v16

### Fixed
- **Exports arrived with `.txt` stuck on the end.** Handed a `text/*` blob,
  Safari decides it knows the type better than the `download` attribute does
  and appends `.txt`, so a CSV saved as `.csv.txt`. The download now carries an
  opaque type, leaving nothing to infer from and the filename honoured as
  written. The share sheet still gets the real media type, so a receiving app
  knows what it is holding. The bytes are identical either way.
- The Data tab named a version twice — the release and the service-worker cache
  number. Only the release is shown now.

### Removed
- The superseded JSON-only roster backup, replaced by the four-format export.

## [0.14.0-beta] — 2026-08-02 · sw v15

### Changed
- **Import and export are on the Data tab only.** The Notes tab now does one
  job: showing, indexing and searching notes.
- **Both kinds share one import and one export.** A dropped file is routed by
  what it contains, so a roster PDF and a notes CSV can arrive together.
  Rosters and notes both export to HTML, TXT, JSON and CSV from the same
  control, and every exported format is recognised on the way back in.
- Each export writes exactly one file, named and typed for the format asked
  for. Nothing is written alongside it.
- Deleting is now three separate actions — roster, notes, or everything — each
  asking twice and naming what will go and how much.

### Added
- **Notes and rosters are matched against each other whichever arrives first.**
  Importing a roster now re-checks every unlinked note against the activities
  that just appeared and reports how many attached, so notes restored before
  their roster are no longer stranded.

## [0.13.1-beta] — 2026-07-29 · sw v14

### Fixed
- **The app could hang on "Loading Transavia Roster…" after a refresh.** Adding
  the notes store raised the database version, and a schema upgrade cannot run
  while another connection holds the old one — a second tab, or the page's own
  predecessor kept alive in the back/forward cache. IndexedDB reports that with
  a `blocked` event and then fires neither `success` nor `error`, so the promise
  waiting on those two never settled. `blocked` is now handled, an open
  connection stands aside when another tab needs to upgrade, and every startup
  step is bounded so a stall becomes a message with a Try again button rather
  than an endless splash.
- Running an older build after a newer one no longer refuses to start: the app
  reopens at whatever schema the device holds, provided the stores it needs are
  there.
- A failure while rendering a view no longer leaves the splash covering an app
  that is otherwise working.

### Changed
- The service worker serves the app shell strictly from its versioned cache and
  no longer refreshes individual files into it in the background. That could
  leave `index.html` and `app.js` from different builds, which breaks the app in
  ways that look nothing like a caching problem. A release is now adopted as one
  atomic set when `VERSION` changes.

## [0.13.0-beta] — 2026-07-29 · sw v13

### Added
- **Notes.** Notes can be attached to any flight or ground duty from an inline
  marker on the row, with as many notes per activity as needed. Each note is
  tagged with the activity's date, time and flight number or duty code.
- **Notes tab** between Crew and Data, listing every note with a search that
  filters on note text, flight number, duty code, date and time as you type.
- **Export** to HTML, TXT, JSON or CSV, each carrying the note text and its
  activity metadata.
- **Import** from the same four formats, matching each entry back to its
  activity on date + time + flight number or duty code, and reporting how many
  were imported and how many linked.
- **Local folder storage.** Where the browser supports it, a folder can be
  appointed and notes are mirrored to it on every change. Notes never leave the
  device either way; see the privacy note in `README.md`.
- MIT licence, this changelog, and a version shown on the Data tab.

## [0.12.0-beta] — 2026-07-29 · sw v12

### Changed
- Duty is the sum of a day's duty periods rather than first check-in to last
  check-out. Anything explicitly not duty — a hotel, a standby call-out, the
  tail of a weekend — ends the period it interrupts, so a day with a hotel in
  the middle counts as two duties instead of one impossible one.
- Duty time fell from 13,747 h to 11,976 h across nine rosters as a result;
  average duty day 8:34.

### Added
- Codes confirmed by crew: `SBC` (standby call-out, not duty), `Z06`/`Z14`/`Z22`
  (tail of a weekend), plus `A22`, `WV3` and the `Sxx` standbys extended from
  families the published list establishes.

### Fixed
- Days with no duty figure are reported by reason. "Runs past 20 hours" was
  being applied to days whose only fault was a single timestamp with nothing to
  measure to.

## [0.11.0-beta] — 2026-07-29 · sw v11

### Added
- Transavia's published 97-code list, giving each code a meaning and a category.
  Duty classification follows it instead of inferring from whether a code
  occupies time on the roster.
- Ground-duty rows show the documented meaning with the raw code beside it.

### Fixed
- `A06`/`A14` (weekend) and `VE1`–`VE3` (vacation) were counted as duty because
  they carry an 8-hour span. So were `CIR`, `CT8`, `CG8`, `NI` and `ZB`.

## [0.10.0-beta] — 2026-07-29 · sw v10

### Fixed
- A leg whose STD falls after midnight prints its departure time on the
  following day's row. The merge took the destination but never the departure,
  leaving the leg with no off-blocks time. Legs gained `depDate`.

## [0.9.0-beta] — 2026-07-29 · sw v9

### Fixed
- A leg spanning a printed page break was split in two: the 2013/2014 page
  header carries `C/I LE` rather than `C/I ATD ATA LE`, so it was read as a
  ground duty and closed the open leg. Rows naming neither a place nor a time
  are now ignored outright.

### Added
- Flights search matches the words on screen, so "taxi" finds `TAX`/`PIC`/`HTR`
  and "lisbon" finds `LIS`.
- Tapping the title bar returns the current list to the top.

## [0.8.0-beta] — 2026-07-28 · sw v8

### Fixed
- Flight numbers compare on their unpadded form, so the crew list's `HV97`
  matches the operating row's `HV097` — for both the crew join and deduplication.
- Designators may mix a letter and a digit; `U28882` is easyJet U2 flight 8882.
- `L,4` was read as an activity, swallowing its row's flight. A single-letter
  token is now always a qualifier, which also fixes `L TAX …` (Taxco is a real
  IATA code).

### Added
- Flights tab filter: Flights / Ground duties / Both.
- `TAX`, `PIC`, `HTR` labelled Taxi; `HTL` labelled Hotel.
- Legs left out of block totals are listed with the reason.

## [0.7.0-beta] — 2026-07-28 · sw v7

### Fixed
- Dutch month abbreviations (`OKT`, `MRT`, `MEI`) resolved to nothing, silently
  discarding 78 of 235 crew rows in the 2010 roster — every March, May and
  October.

## [0.6.0-beta] — 2026-07-28 · sw v6

### Added
- The detail sheet can be dragged down to dismiss; a long pull reloads.

## [0.5.0-beta] — 2026-07-28 · sw v5

### Added
- Airport names under the IATA pair in the Flights tab.
- Hours drill-through lists each day's actual legs and ground duties.
- Aircraft icon adopted; earlier icon versions removed.

## [0.4.0-beta] — 2026-07-28 · sw v4

### Added
- Every IATA code, not just currently served airports — 9,753 including 476
  retired ones. `AHU` and `HRK` had been dropped by a `scheduled_service`
  filter, which encodes present-day status.

## [0.3.0-beta] — 2026-07-28 · sw v3

### Added
- Hours tab: block and duty time by week, month or year.
- Retired airport codes (`TXL`, `THF`, `SXF`) recovered from closed fields.

### Fixed
- Roster times are UTC, not local station time. Reading them as local put 104
  legs outside a plausible block speed, `KEF→AMS` at 2038 km/h.

## [0.2.0-beta] — 2026-07-28 · sw v2

### Changed
- Restyled on the transavia.com design system.

## [0.1.0-beta] — 2026-07-28 · sw v1

### Added
- First release: PDF roster parsing, map, routes, flights, crew overlap
  analytics, offline PWA shell.
