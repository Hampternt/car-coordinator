# Day cards, plan ahead, and car types

**Status:** built (2026-12-19) on `day-cards-and-car-types`, as 0.19.0; awaiting the migration review and smoke load.

Supersedes the October draft `manifests/2026-10-09-car-types.md` (two types,
lift *spots*); its migration notes still apply where they are not changed here.
Takes up INVENTORY's 💭 **Plan ahead, saved to a date** and 💭 **Lift cars**.

Design canvas (the look to match):
https://claude.ai/artifact/QPWpHxcZG7qF1hBiHkPzDN — artboards *Day strip*,
*Route table*, *Car types*.

## Goal

1. **See which day you are planning, and which days are already planned.**
   Beside the date heading, a strip of day cards (today and the six days
   after it) shows the day being planned in hi-vis yellow, today with a blue
   underline, weekends dimmed. A card whose date already has a saved plan
   carries a small token on its top edge. Clicking a card opens that day.
2. **Plan ahead.** Every date keeps its own day plan, so tomorrow, Monday and
   next Thursday can each be planned, left, and come back to unchanged.
3. **Car types at a glance.** Every car is a lift truck, van, pickup or car,
   shown as a small drawn icon wherever the car appears.
4. **Lift-truck warning.** A lift truck parked in Spot 1, 2 or 3 is warned
   about like the existing clashes: listed in the amber box and striping the
   row, never blocking the choice.

## Decisions

Made by the owner, 2026-12-19:

- **Own plan per date.** Each date keeps its full day plan (routes, drivers,
  cars, positions, rounds). *Not chosen:* storing only changes on top of the
  weekday template; a strip that only moves the date.
- **Four car types**: Lift truck, Van, Pickup, Car. *Not chosen:* October's
  two (van, lift car).
- **Where a lift truck warns:** a per-position **No lift trucks** tick,
  starting ticked on Spot 1, Spot 2 and Spot 3. Spot 4, Spot 5, Gate and
  Garage are fine. *Not chosen:* October's "Lift cars" tick on Spot 4, 5 and
  Gate, which warned at the Garage too.
- **Dated plans sync through the shared plan**, like everything else.
  *Not chosen:* keeping future days on the PC that made them.

The storage call (costly to redo, so settled here; approving the plan
approves it):

- **Every route carries its own `date`.** The plan keeps one flat route list;
  the day plan shows the routes whose date is the open day. Sync already
  sends adds, removals and field changes per route, so dated plans sync with
  no new op kinds, and route order stays one list whose per-day order is the
  relative order of that day's routes.
- **Which day is open is a per-browser setting** (like the Colours switch),
  not part of the plan. Today the plan's `date` is a synced field, so one
  manager changing it moves the other. That stops: each manager can sit on a
  different day. The "who is editing" tint shows only when both are on the
  same day.
- *Not chosen:* a map of dates to route lists (needs date-scoped sync ops); a
  shared open day (one manager's click moves the other's screen); swapping the
  open day in and out of a stored list (every click becomes a burst of synced
  deletes and adds).

Kept from October, not reopened:

- Icons are drawn (inline SVG, `currentColor`), the same on every PC. No emoji.
- The printed sheet is unchanged: no icons, no warnings, no tokens.

Smaller calls taken by Claude (say if any is wrong):

- **The token** is a small steel-blue mark (a calendar with a tick) on the
  card's top edge, shown when that date has routes of its own. **No number:**
  the canvas showed one, but a route count reads the same on every planned
  day, and a count of changes from the weekday template is fiddly for little
  gain. The canvas's "dot" variant is not built.
- **Opening a date with no plan** shows a one-line bar in place of the
  routes: *Nothing planned for Monday 21/12 yet. Start from: Monday's
  template · Friday 18/12's plan · Empty.* The template button shows only when
  that template has routes. Nothing is saved, and no token appears, until one
  is chosen.
- **Plan for tomorrow** keeps working: on opening, a passed date still moves
  to the next working day, which now means opening that date's plan. The
  passed day's plan stays saved under its own date. Keep goes back to it.
- **Old dated plans are kept.** Nothing prunes past dates in this build.
  If that grows a problem, it becomes a 💭.
- **The car box's picker** (the custom grid, `#picker`) lists cars grouped by
  type under a heading with the type's icon, as on the canvas's *Car types*
  artboard. A lift truck that would land in a No lift trucks spot says so in
  its note, so the choice is informed before it is made, as October planned.
  The car box itself shows the type icon at its left edge, as in the owner's
  screenshot.
- **Existing cars all start as Van.** The owner sets the lift trucks, pickups
  and cars on the Cars tab after updating.

## Guidelines

Read first: `HANDOFF.md`; this plan; the canvas; `docs/store.js` (`normalise`,
`SCHEMA`, the newer-schema `trouble` path); `problems()` in `docs/app.js`
(~line 603: amber box and row stripes); the date box and "Plan for tomorrow"
(`nextWorkingDay`, ~line 128 and 210, and step 6 of start-up, ~line 6231);
the route row (~line 1411) and the car picker (`picking`, `pickChoices`,
~line 5484); the
Cars and Positions tabs and the rail; `docs/sync.js` (field ops, the kinds
map ~line 550, `joinPreview`); `docs/share.js`; the header of
`docs/updates.js` (wording rules, Announce and cut).

**Base:** cut from `origin/dev`, back to `dev` through a PR. `main` only after
the owner tests the update on dev (memory: main only after the owner tests dev).

**Saved data (schema 6 → 7).** One schema bump for both features:

- Routes gain `date` (`YYYY-MM-DD`). The plan-level `date` leaves the plan and
  becomes the per-browser open day (a `Store` pref). Everything that acts on
  "the day plan" now acts on the open day's routes: the sheet, the share
  code, templates (Save and Load), Clear, clashes, the parking map, the rail's
  "assigned to".
- Cars gain `type`: `'lift' | 'van' | 'pickup' | 'car'`, default `'van'`.
- Positions gain `noLift` (bool).
- `normalise` validates all of it and gives a route with a missing or bad
  date the open day (one repair line, not one per route).
- Sync: the `date` meta field stops syncing. Check how `joinPreview` and the
  offline review describe a date line and drop it. A newer room is read-only
  to an older copy, as already built.

**Migration (memory: updates never wipe data; plan before touching state).**

- **Who holds the old shape:** every browser, save file, backup and archive on
  schema 6 or earlier, plus every shared-plan room.
- **What they see after updating:** every route they had takes the plan's
  saved date, and that date opens, so their plan is on screen as before with
  a token on its card. No other date has a plan. Every car is a Van.
  Positions whose names read as Spot 1, Spot 2 or Spot 3 (matched ignoring
  case and spaces) start ticked No lift trucks. No warning appears until a car
  is set to Lift truck.
- **Older copies (checked on `origin/dev`):** `migrate` loads a newer plan
  with a warning that anything the newer version added is lost once you make
  a change. So a schema-6 copy saving a schema-7 file or browser drops car
  types and the ticks, and shows every dated route at once with no dates. The
  update note therefore says **update every PC before planning ahead**, as
  the driver-tags note did. Archives and Backups hold the copy from before.
  In a shared plan, an older copy in a newer room already goes read-only.
- **Share codes:** carry the open day only, as now, plus the open day's car
  types and position ticks. An older copy reading a new code ignores the
  extra fields.
- **Nothing is renamed or removed,** so no question is asked. Archives keep
  the untouched schema-6 copy as for every update.
- `npm run upgrade` (old full checkout, memory: end-gate gotchas) proves an
  old plan opens with nothing lost.

**Look.** Match the canvas: day cards 146 × 132 px, today's underline and
"Today" chip in the steel tokens, the token pill in `--steel` on the card's
top edge. Colours come only from `style.css` tokens, and the colour guard
fails anything else. Add new tokens there, light and dark. Car icons from the
canvas's SVGs. The lift-truck chip and warning lines use the existing caution
and advice tokens. Every card is a real `<button>` with an `aria-label` that
says the day and whether it is pre-planned. The strip wraps under the heading
on a narrow screen.

**Warning wording** follows `updates.js` rules, e.g. "EL 41203 is a lift truck
at Spot 1, which is marked No lift trucks."

**Gates:** quick gate `scripts/check.sh`, plus `npm run test:car` when logic
changes. Full gate `npm test` once at the end. `npm run screens` too, since
it sits outside `npm test` (memory: end-gate gotchas). This change reshapes
saved data, so it gets one review pass, scoped to the migration and sync
diff, before the full gate.

**Release:** Announce and cut the next minor version (0.19.0), `must: true`.
The note says what changed, that every PC should be updated before planning
ahead (an older copy drops what this adds), and that Spot 1–3 start ticked.

## Done when

- The day strip sits right of the date heading. The planned day is yellow,
  today underlined, weekends dimmed. Clicking a card, or ‹ ›, opens that day.
- A date with routes of its own shows the token on its card. A date with none
  shows no token, and opening it offers Start from: template, previous plan,
  or empty.
- Planning Monday, then switching to Tuesday and back, finds Monday exactly as
  left. Printing, the share code and Clear act on the open day only.
- On the Cars tab each car has four icon buttons for its type. The icon shows
  on the Cars tab, the rail and each route's car cell.
- The car picker lists cars grouped by type, and a lift truck says when its
  route's spot is ticked No lift trucks.
- On the Positions tab each position has a No lift trucks tick. Spot 1–3
  start ticked after the update.
- A lift truck at a ticked position is listed in the amber box, stripes the
  row and outlines its position box. Moving it to an unticked spot clears
  all three. A van at Spot 1 warns about nothing.
- In a shared plan, a dated plan made on one PC appears on the other, with its
  token. Each PC can sit on a different day.
- An old plan updated to this version loses nothing, and its own day shows
  the token.

## Test it yourself

Load the test data: on the Data tab, **Import** `scripts/fixtures/dev-data.json`
(the build extends it with car types, ticks and two dated plans; it is made up).

1. **Day strip.** The strip shows today plus six days, with the planned day
   yellow. Click Monday: the heading says Monday, and the plan is Monday's.
2. **Plan ahead.** Click a day with no token: the bar offers Start from. Pick
   its template (or Empty): the card gains a token. Change a driver. Click
   another day, then back: your change is still there.
3. **Nothing leaks.** Print preview on Monday shows Monday's routes only, with
   no tokens or icons on paper.
4. **Car types.** On the Cars tab, set EL 41203 to Lift truck. Its icon
   changes there, in the rail and in the route's car cell. Open a car box: the
   cars are grouped by type.
5. **Lift warning.** Put the lift truck at Spot 1: amber line, striped row,
   orange position box. Move it to Spot 4: all three clear. On the Positions
   tab, tick No lift trucks on Spot 4: the warning comes back.
6. **Shared plan** (two browsers in the room). Plan Wednesday on one: the
   other's Wednesday card gains a token. Stay on different days on each and
   edit: neither is moved to the other's day.
7. **Upgrade.** Run `npm run upgrade` and open the updated plan: your routes
   are all there, under their date, every car is a Van, and Spot 1–3 are
   ticked. Open the same file in the old checkout: it warns that the newer
   version's additions will be lost on a change.

## Built

*(2026-12-19, on `day-cards-and-car-types`; released as 0.19.0, `must: true`)*

**What changed**

- **Saved plan (schema 6 → 7, `docs/store.js`).** Every route carries its
  `date`. Undated routes take the plan's old date, else the open day; a date
  that is not a real day is put on the open day and said once. The plan-wide
  `date` goes. Cars gain `type` (default `van`); positions gain `noLift`,
  ticked when the name reads Spot 1, 2 or 3 (case and spaces ignored). Nothing
  is written until a change, and an old plan opens on its own date with its
  token. Which day is open is a per-browser pref (`carcoord:pref:openDay`),
  never in the plan.
- **Plan tab (`docs/app.js`, `docs/style.css`).** The day strip sits in a
  `.date-row` beside the heading: today plus six days, 146×132 buttons with
  aria-labels, ‹ › to step, open day hi-vis, today underlined with its chip,
  weekends dimmed, the steel token on days with routes. It wraps below the
  heading when there is no room beside it. A day with no routes shows the
  Start from bar (its weekday template, the nearest plan, Empty) in place of
  the table. Every day-plan reader (table, warnings, picker, rail, map,
  sheet, share code, Clear, templates, the week) works on the open day's
  routes only. Set to tomorrow, the Date box and Keep move the open day; a
  passed day moves to the next working day on open, its plan kept under its
  own date.
- **Car types.** Four drawn SVG icons (lift truck, van, pickup, car) as
  buttons in a new Type column on the Cars tab, and beside the car in the
  rail and in each route's car cell. The car picker groups by type with
  headings, A to Z in each.
- **Lift-truck warning.** A No lift trucks column on the Positions tab. A
  lift truck at a ticked position adds "⟨reg⟩ is a lift truck at ⟨spot⟩,
  which is marked No lift trucks" to the amber box, stripes the row, warns
  in the car cell, outlines the map box (`.parking-lift`), and the picker
  says "No lift trucks at ⟨spot⟩" before it is picked. Never blocks.
- **Shared plan (`docs/sync.js`, `docs/presence.js`, `roomPatch`).** Dated
  routes travel as ordinary route fields; undated routes arriving from a room
  are stamped only with the plan's own real date (never a browser's open
  day), and the plan-wide date goes. A room base kept by an older build is
  moved over to schema 7 before the replica is built, so the move's
  defaults are never sent as edits over the other PC's. Take and Restore
  list the days only this PC has planned among what stays in the Backup. The join/Look first preview says "has plans for N days,
  A to B". Presence carries `day`; marks show only when both are on the
  same day. Each PC stays on its own day.
- **Share codes (`docs/share.js`).** A code carries the open day only, plus
  the types of its non-van cars and the ticks of the spots it uses; loading
  replaces only that day's routes. A code's day counts only when the
  calendar has it.
- **Help and release.** The date's ⓘ text describes the cards; 0.19.0 entry
  in `docs/updates.js` and the six version places moved.
- **Tests.** smoke: the strip, token, today, weekend, size and labels;
  switching days; Start from; Clear on one day; the sheet and a share code
  on one day; type buttons, rail and car-cell icons; picker groups; the
  lift warning in box, row and map, clearing and returning; the ticks; a
  schema 6 plan opened as 7 with no notice and nothing written. sync-ui: a
  dated plan reaches the other PC with its token while each stays on its own
  day, and no op carries an open day. presence-ui: marks go on another day
  and come back. upgrade: plans before 7 open with routes under their date.

**Test data.** `scripts/fixtures/dev-data.json` (made up) now has car types
(car-07 pickup, car-12 car, car-16 and car-17 lift trucks on no route, the
rest vans), explicit No lift trucks ticks (Spot 1–3), and two dated plans:
Monday 21/12/2026 (the plan's own date, 15 routes) and Tuesday 22/12/2026
(6 routes). It stays a schema 4 file so it doubles as an old plan; load it
with Data → Import. The tests shift its dates to 2099 so they never pass.

**Full gate**

```
npm test (versions, map, sync, sync-relay, sync-ui, presence-ui, smoke, breadify)
  VERSIONS OK · map checks passed · sync checks passed · sync-relay checks passed
  sync-ui checks passed · presence-ui checks passed
  smoke: all checks passed (3 groups skipped: this browser crashes reading back a stored file handle)
  breadify: all passed
  2639 ok, 0 FAIL, exit 0 (rerun after the review fixes, 6ef3580)
npm run screens: no console errors, 4 warnings raised and asserted (exit 0)
npm run upgrade -- <origin/main extracted>: upgrade check passed: 0.18.0 to 0.19.0 (71 ok, exit 0)
```

**Done differently, and why**

- *Test it yourself* names EL 41203, which the fixture does not have: use
  EL 41027 (route 1, Spot 1) or EL 41033 (route 2, Spot 2). Step 5's "move
  it to Spot 4" clears the lift warning, but EL 41027 is also on route 12,
  so its row keeps that other warning; EL 41033 clears fully.
- A day card or ‹ › opens the day and writes nothing. Only the deliberate
  paths that loaded the weekday's crew before dated plans still do: a whole
  date typed in the Date box, and Set to tomorrow. Who is in is shared, so
  those two reach the other manager, as they always did.
- Clear no longer moves the date to the next working day: it blanks the
  open day and stays on it.
- Empty means the nearest plan's route names (or the defaults'), with
  nothing filled in, so the day gets its token at once.
- After a Take, import or restore holding several days, a PC whose open day
  has nothing opens the first planned day from today on (else the last
  before), rather than an empty day.
- A day-mode share code sets types and ticks only on cars and positions it
  adds; an existing car or spot keeps its own.
- A route with no day counts as on every day. Only an old cached store.js
  beside the new app.js leaves one; without this a half-updated cache drew
  no routes.
- In a shared plan an older copy (0.16.0 checked) only reads and says Update
  the app once this build writes to the room, as for any newer schema; the
  0.19.0 note says so. sync-ui's 0.16.0 case was rewritten to that.
- Backup checks in smoke and sync-ui accept the newest backup when it
  already holds the plan as it was (a backup equal to the newest is not
  taken twice), since the schema 7 move makes the Start of day backup equal.
- upgrade scenario f expected 0.18.0 to lack driver tags and weekday
  templates; those expectations now apply only to builds before them, and
  the qr.js 404 is expected only when the old index.html names qr.js.

**Known, left as is:** two PCs pressing Start from on the same empty day
within the sync delay both add routes, so the day holds two sets; delete
one by hand.

**For review (saved data and sync):** `normalise` in `docs/store.js` (the
6 → 7 move), the old room base moved over in `roomStart`, `datedPlan`
in `roomPatch`, `Sync.joinPreview`'s days and `onlyHere.days`, the
presence `day` field, and share codes' `k`/`n` fields. The review's four
fixes landed in 6ef3580.
