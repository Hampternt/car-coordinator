// Headless smoke test. Serves docs/ over http (File System Access and
// clipboard APIs need a secure-ish origin), drives the UI, and fails on any
// console error. Run: npm test
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { startServer } from './serve.mjs';
import { colourGuard } from './colour-guard.mjs';

const server = await startServer();
const base = server.base;

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
};
/* For the checks whose answer is a list: the failure reads better when it
   prints what it got than when it prints `false`. */
const same = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

// CI and this container ship Chromium at a fixed path; fall back to whatever
// Playwright manages locally.
const EXECUTABLE = process.env.CHROMIUM_PATH || undefined;
// The share handlers encode/decode asynchronously; wait for the result
// rather than reading straight after the click.
const copyCode = async (pg, mode) => {
  await pg.evaluate(() => { const t = document.querySelector('#shareOut'); if (t) t.value = ''; });
  await pg.click(`[data-act="share-make"][data-mode="${mode}"]`);
  await pg.waitForFunction(() => { const t = document.querySelector('#shareOut'); return t && t.value.startsWith('CC1'); });
  return pg.locator('#shareOut').inputValue();
};
const readCode = async (pg, code) => {
  await pg.fill('#shareIn', code);
  await pg.click('[data-act="share-read"]');
  await pg.waitForSelector('#shareDlg[open]', { timeout: 5000 }).catch(() => {});
};

const browser = await chromium.launch(EXECUTABLE ? { executablePath: EXECUTABLE } : {});
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(base, { waitUntil: 'networkidle' });
// The day a plan opened now is for. Fixtures that are not about dates are
// dated this day, so a passed date never moves under them and raises Keep.
const PLAN_DAY = await page.evaluate(() => nextWorkingDay());
const PLAN_DMY = PLAN_DAY.split('-').reverse().join('/');

// --- first run ---
// The tab's own empty message, not the template shelf's further down it.
check('loads with an empty car list', await page.locator('#tab-plan > .empty').isVisible());
// One notice, and it is the line about the ⓘ buttons: no warning, and no
// update note.
check('a first run shows one notice, the line about the \u24d8 buttons, and no warnings', (await page.locator('#notices .notice').count()) === 1
  && (await page.locator('#notices .notice.info').innerText()).includes('New here? Click any \u24d8 to see what that part does.')
  && (await page.locator('#notices .notice.warn').count()) === 0,
  await page.locator('#notices').innerText());
check('and it has no button but its \u2715', (await page.locator('#notices .notice button').count()) === 1);
// Put away, as a leader who does not want it would: the rest of this page's
// cases count notices from none.
await page.locator('#notices .notice [data-act="dismiss"]').click();
check('its \u2715 puts it away in this browser for good', await page.evaluate(() => localStorage.getItem('carcoord:pref:infoHint') === 'done'));
await page.reload({ waitUntil: 'networkidle' });
check('so it is not there after a reload', (await page.locator('#notices .notice').count()) === 0, await page.locator('#notices').innerText());
check('after a normal start, the static line pointing at the recovery page is gone', (await page.locator('#notices .boot-line').count()) === 0);
check('a first run is no load trouble, and has no saved text', await page.evaluate(() => Store.loadTrouble() === false && Store.savedText() === null));
check('the release notes load, newest first at the running version', await page.evaluate(() =>
  typeof UPDATES !== 'undefined' && Array.isArray(UPDATES) && UPDATES[0].version === APP_VERSION),
  await page.evaluate(() => `${typeof UPDATES === 'undefined' ? 'no UPDATES' : UPDATES[0] && UPDATES[0].version} / ${APP_VERSION}`));

// An unescaped quote in an inline data: URI silently dumps the rest of the
// attribute into the document as text, which nothing else here would catch.
const leaked = await page.evaluate(() => {
  let text = '', n = document.body.firstChild;
  while (n && n.nodeType === Node.TEXT_NODE) { text += n.textContent.trim(); n = n.nextSibling; }
  const first = document.body.children[0];
  return { text, first: first ? first.tagName : 'none', ok: text === '' && first === document.querySelector('header.topbar') };
});
// Report what is actually first, not the text walk: a leaked attribute
// becomes an element, so leaked.text is empty even when this fails.
check('no markup leaked into the page', leaked.ok, leaked.ok ? '' : `body starts with <${leaked.first}> ${leaked.text}`);

// A first run's Labels tab: the car and position labels, then the five
// ready-made driver tags in a section of their own.
await page.click('[data-act="tab"][data-tab="labels"]');
// A heading's ⓘ is part of its text; the words are what count here.
same("a first run's Labels tab has two sections", (await page.locator('#tab-labels h2').allInnerTexts()).map((s) => s.replace(/\s*ⓘ$/, '')), ['Car and position labels', 'Driver tags']);
same('and the ready-made driver tags under Driver tags',
  await page.locator('#driverTagList tbody tr [data-field="name"]').evaluateAll((n) => n.map((x) => x.value)),
  ['Sick', 'Holiday', 'Vacation', 'Course', 'Special situation']);
same('with the car labels as before', await page.locator('#labelList tbody tr [data-field="name"]').evaluateAll((n) => n.map((x) => x.value)),
  ['Out of service', 'Unavailable', 'Workshop']);

// A first run's shelf: Monday to Friday, empty, never offered on a day.
same("a first run's shelf holds Monday to Friday, empty and offered on no day",
  await page.evaluate(() => state.weekdayTemplates === true && state.templates.map((t) => `${t.id}:${t.name}:${t.weekday}:${t.routes.length}`)),
  ['tpl-weekday-1:Monday::0', 'tpl-weekday-2:Tuesday::0', 'tpl-weekday-3:Wednesday::0', 'tpl-weekday-4:Thursday::0', 'tpl-weekday-5:Friday::0']);

// --- add cars, assign one, mark another ---
await page.click('[data-act="tab"][data-tab="cars"]');
await page.fill('#newCar', 'AA11111 BB22222 CC33333');
await page.click('#tab-cars [data-act="add-car"]');
check('adds three cars from one box', (await page.locator('#tab-cars tbody tr').count()) === 3);

await page.click('[data-act="tab"][data-tab="plan"]');
const firstRow = page.locator('#tab-plan tbody tr').first();
await firstRow.locator('[data-field="driver"]').fill('Test Driver');
await firstRow.locator('[data-field="carId"]').selectOption({ index: 1 });
await firstRow.locator('[data-field="positionId"]').selectOption({ index: 1 });
check('assigns a driver, car and position', (await firstRow.locator('[data-field="driver"]').inputValue()) === 'Test Driver');

// --- the packing round is a column of its own ---
await firstRow.locator('[data-field="round"]').fill('2');
check('position and round are separate columns', (await page.locator('#tab-plan thead th').allInnerTexts()).join('|').includes('Position|Round'));
check('the round takes free text', (await firstRow.locator('[data-field="round"]').inputValue()) === '2');

// Leaving a round redraws the plan, because the clash rule moved with it. The
// click that ends the edit must still land: a redraw between mousedown and
// mouseup would swallow it, and the leader would silently lose every click
// made straight after typing a round.
const secondRow = page.locator('#tab-plan tbody tr').nth(1);
const thirdRow = page.locator('#tab-plan tbody tr').nth(2);
await secondRow.locator('[data-field="round"]').click();
await page.keyboard.type('3');
await thirdRow.locator('[data-act="toggle"][data-field="highlight"]').click();
check('a click that ends a round edit still lands',
  (await secondRow.locator('[data-field="round"]').inputValue()) === '3' && (await thirdRow.getAttribute('class')).includes('hl'),
  `round=${await secondRow.locator('[data-field="round"]').inputValue()} class=${await thirdRow.getAttribute('class')}`);
await thirdRow.locator('[data-act="toggle"][data-field="highlight"]').click();   // put it back

// --- the driver roster ---
// The roster starts empty, like the car list, and only ever offers names: the
// day plan's driver box stays free text, so nothing here can refuse a name.
await page.click('[data-act="tab"][data-tab="drivers"]');
check('the roster starts empty', await page.locator('#tab-drivers .empty').first().isVisible());
await page.fill('#newDriver', 'Roster One, Roster Two');
await page.click('#tab-drivers [data-act="add-driver"]');
check('one box adds several drivers, split on commas not spaces',
  (await page.locator('#tab-drivers tbody tr').count()) === 2
  && (await page.locator('#tab-drivers tbody tr').first().locator('[data-field="name"]').inputValue()) === 'Roster One');
await page.click('#tab-drivers tbody tr:nth-child(2) [data-act="up"]');
check('the roster reorders', (await page.locator('#tab-drivers tbody tr').first().locator('[data-field="name"]').inputValue()) === 'Roster Two');
await page.locator('#tab-drivers tbody tr').first().locator('[data-field="name"]').fill('Roster Three');
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="drivers"]');
check('roster edits survive a reload', (await page.locator('#tab-drivers tbody tr').first().locator('[data-field="name"]').inputValue()) === 'Roster Three');

await page.click('[data-act="tab"][data-tab="plan"]');
await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').click();
same('the roster reaches the day plan, as a grid to pick from',
  await page.locator('#picker .pick-name').allInnerTexts(), ['Roster One', 'Roster Three']);
await page.keyboard.press('Escape');
check('the rail shows who is in today', (await page.locator('#tab-plan [data-panel="drivers"] li').count()) === 2);
// The driver typed into row 1 earlier is not on the roster, which is allowed:
// put a roster name on row 2 and the rail should find it.
await page.locator('#tab-plan tbody tr').nth(1).locator('[data-field="driver"]').fill('roster three ');
// Deliberately no tab switch here. Leaving and returning forces a full
// render() and would hide the thing actually under test: typing a name has to
// move the rail by itself, while the leader is still looking at the plan.
check('the rail follows a name as it is typed, with no other interaction',
  (await page.locator('#tab-plan [data-panel="drivers"] li').first().innerText()).includes('Route 2'),
  await page.locator('#tab-plan [data-panel="drivers"] li').first().innerText());
check('the rail matches a name however it was typed',
  (await page.locator('#tab-plan [data-panel="drivers"] li').first().innerText()).includes('Route 2'),
  await page.locator('#tab-plan [data-panel="drivers"] li').first().innerText());
await page.locator('#tab-plan [data-panel="drivers"] li').first().locator('[data-act="toggle"]').click();
const crew = () => page.locator('#tab-plan [data-panel="drivers"] .rail-count').innerText();
const inToday = () => page.locator('#tab-plan [data-panel="drivers"] li:not(.away)')
  .evaluateAll((rows) => rows.map((r) => r.querySelector('.rail-name').value));
check('marking someone away leaves them on the rail, marked away',
  (await page.locator('#tab-plan [data-panel="drivers"] li').count()) === 2
  && (await page.locator('#tab-plan [data-panel="drivers"] li.away').count()) === 1
  && (await crew()) === '1 in · 1 away', await crew());
// The one worth seeing: away, and still written into route 2.
check('and still shows the route they were written into',
  (await page.locator('#tab-plan [data-panel="drivers"] li.away .assign').innerText()).includes('Route 2'));
check('but leaves the route they were written into alone',
  (await page.locator('#tab-plan tbody tr').nth(1).locator('[data-field="driver"]').inputValue()) === 'roster three ');

// Deleting a driver must not touch the day plan: that text is the plan.
await page.click('[data-act="tab"][data-tab="drivers"]');
const delDriver = page.locator('#tab-drivers tbody tr').first().locator('[data-act="del"]');
await delDriver.click();
await delDriver.click();                              // two-click confirm
check('a deleted driver leaves the roster', (await page.locator('#tab-drivers tbody tr').count()) === 1);
await page.click('[data-act="tab"][data-tab="plan"]');
check('and the route keeps the name that was typed there',
  (await page.locator('#tab-plan tbody tr').nth(1).locator('[data-field="driver"]').inputValue()) === 'roster three ');
await page.locator('#tab-plan tbody tr').nth(1).locator('[data-field="driver"]').fill('');

// --- driver day groups ---
// A group is a named set of people, and applying it answers "who is in
// today". It says nothing about who drives which route.
await page.click('[data-act="tab"][data-tab="drivers"]');
await page.fill('#newDriver', 'Group One, Group Two');
await page.click('#tab-drivers [data-act="add-driver"]');          // roster: Roster One, Group One, Group Two
await page.fill('#newGroup', 'Monday');
await page.click('[data-act="add-group"]');
await page.fill('#newGroup', 'Weekend');
await page.click('[data-act="add-group"]');
check('two groups can be made', (await page.locator('#tab-drivers .group').count()) === 2);

const group = (name) => page.locator('#tab-drivers .group', { has: page.locator(`[data-field="name"][value="${name}"]`) });
await group('Monday').locator('.chip', { hasText: 'Roster One' }).click();
await group('Monday').locator('.chip', { hasText: 'Group One' }).click();
await group('Weekend').locator('.chip', { hasText: 'Group Two' }).click();
check('a group holds the drivers ticked into it', (await group('Monday').locator('.chip.on').count()) === 2);

await group('Monday').locator('[data-act="apply-group"]').click();
await page.click('[data-act="tab"][data-tab="plan"]');
check('applying a group sets who is in today', (await crew()) === '2 in · 1 away', await crew());
check('and says how the day now stands', (await page.locator('#notices .notice').last().innerText()).includes('Monday: 2 drivers in, 1 away'),
  await page.locator('#notices .notice').last().innerText());

// The one that matters: applying a second group must take the first group's
// leftovers out, not simply add its own people in.
await page.locator('#tab-plan [data-panel="drivers"] [data-act="apply-group"]', { hasText: 'Weekend' }).click();
check('applying another group replaces the crew rather than adding to it',
  JSON.stringify(await inToday()) === JSON.stringify(['Group Two']), JSON.stringify(await inToday()));

await page.reload({ waitUntil: 'networkidle' });
check('the applied crew survives a reload',
  JSON.stringify(await inToday()) === JSON.stringify(['Group Two']), JSON.stringify(await inToday()));
await page.click('[data-act="tab"][data-tab="drivers"]');
check('and so do the groups and their members',
  (await page.locator('#tab-drivers .group').count()) === 2 && (await group('Monday').locator('.chip.on').count()) === 2);

// A driver who leaves the roster leaves the groups with them.
const delRosterOne = page.locator('#tab-drivers tbody tr', { has: page.locator('[data-field="name"][value="Roster One"]') }).locator('[data-act="del"]');
await delRosterOne.click();
await delRosterOne.click();                           // two-click confirm
check('deleting a driver takes them out of every group', (await group('Monday').locator('.chip.on').count()) === 1);
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="drivers"]');
check('and that sticks, with no repair notice on the way back',
  (await group('Monday').locator('.chip.on').count()) === 1 && (await page.locator('#notices .notice').count()) === 0,
  await page.locator('#notices').innerText());

// Renaming and deleting a group.
await group('Weekend').locator('[data-field="name"]').fill('Saturday');
// Typing does not redraw (that is what keeps the caret), so come back to the
// tab before matching on the value the markup carries.
await page.click('[data-act="tab"][data-tab="plan"]');
await page.click('[data-act="tab"][data-tab="drivers"]');
const delGroup = group('Saturday').locator('[data-act="del"]');
await delGroup.click();
await delGroup.click();
check('a group can be renamed and deleted', (await page.locator('#tab-drivers .group').count()) === 1);
await page.click('[data-act="tab"][data-tab="plan"]');

// --- the left rail carries the fleet beside the plan ---
check('the rail lists every car', (await page.locator('#tab-plan [data-panel="cars"] li').count()) === 3);
const firstCar = page.locator('#tab-plan [data-panel="cars"] li').first();
check('the rail says where the assigned one went',
  (await firstCar.locator('.rail-name').inputValue()) === 'AA11111'
  && (await firstCar.locator('.assign').innerText()).trim() === 'Route 1',
  await firstCar.innerText());
check('the rail calls the others free', (await page.locator('#tab-plan [data-panel="cars"] .assign.none').count()) === 2);
check('the pools below the table are gone', (await page.locator('#tab-plan .pool').count()) === 0);

// --- the sheet reflects the plan ---
await page.click('[data-act="tab"][data-tab="preview"]');
const sheet = await page.locator('#sheet').innerText();
check('sheet shows the driver', sheet.includes('Test Driver'));
check('sheet shows the car', sheet.includes('AA11111'));
// Four columns is the whole constraint: the sheet mirrors the paper list on
// the pillar, so the round rides inside the packing cell rather than taking a
// column of its own.
check('sheet folds the round into the packing cell', /Spot 1\/2/.test(sheet), sheet.split('\n').slice(0, 3).join(' / '));
check('sheet still has four columns', (await page.locator('#sheet thead th').count()) === 4);
check('and the gap spacer still spans all four', (await page.locator('#sheet tr.spacer td').first().getAttribute('colspan')) === '4');

// --- survives a reload (localStorage) ---
await page.reload({ waitUntil: 'networkidle' });
check('state survives a reload', (await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue()) === 'Test Driver');
check('the round survives a reload', (await page.locator('#tab-plan tbody tr').first().locator('[data-field="round"]').inputValue()) === '2');

// --- backups and restore ---
await page.click('[data-act="clear-day"]');
await page.click('[data-act="clear-day"]');           // two-click confirm
check('clear wipes the driver', (await firstRow.locator('[data-field="driver"]').inputValue()) === '');
check('clear wipes the round too', (await firstRow.locator('[data-field="round"]').inputValue()) === '');
await page.click('[data-act="tab"][data-tab="data"]');
check('clearing left a backup', (await page.locator('#tab-data table tbody tr').count()) >= 1);
const restoreBtn = page.locator('[data-act="restore"]').first();
await restoreBtn.click();
await restoreBtn.click();                             // two-click confirm
await page.click('[data-act="tab"][data-tab="plan"]');
check('restore brings the driver back', (await firstRow.locator('[data-field="driver"]').inputValue()) === 'Test Driver');
check('restore brings the round back', (await firstRow.locator('[data-field="round"]').inputValue()) === '2');

// Restore goes by the backup's time, as Archives' does: a backup taken between
// the two clicks (another tab) shifts the rows, and the second click still
// restores the one first clicked (review, 2026-10-01).
await page.click('[data-act="tab"][data-tab="data"]');
const armedAt = await page.locator('[data-act="restore"]').first().getAttribute('data-id');
await page.locator('[data-act="restore"]').first().click();
await page.evaluate(() => {
  const other = JSON.parse(JSON.stringify(state));
  other.routes[0].driver = 'Another Tab';
  Store.snapshot(other, 'Another tab');
  render();
});
await page.locator(`[data-act="restore"][data-id="${armedAt}"]`).click();
check('Restore restores the backup first clicked, though another was taken between the clicks',
  await page.evaluate((key) => notices.some((n) => n.text === `Restored the backup from ${when(key.split('#')[0])}.`) && state.routes[0].driver !== 'Another Tab', armedAt));
await page.click('[data-act="tab"][data-tab="plan"]');

// With the browser's storage full the backup a delete promises cannot be
// stored, so nothing is thrown away, and the warning says why (review,
// 2026-10-01).
await page.evaluate(() => {
  window.realSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (key === 'carcoord:backups') throw new DOMException('full', 'QuotaExceededError');
    return window.realSetItem.call(this, key, value);
  };
});
const routesBefore = await page.evaluate(() => state.routes.length);
const lastDel = page.locator('#tab-plan tr[data-route]').last().locator('[data-act="del"]');
await lastDel.click();
await lastDel.click();
check('a delete with no room for its backup deletes nothing, and says so',
  (await page.evaluate(() => state.routes.length)) === routesBefore
  && (await page.locator('#notices').innerText()).includes('Could not take a backup'),
  await page.locator('#notices').innerText());
await page.evaluate(() => { Storage.prototype.setItem = window.realSetItem; notices = []; render(); });

// --- export / import round trip ---
await page.click('[data-act="tab"][data-tab="data"]');
const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="export"]')]);
const exported = await readFile(await download.path(), 'utf8');
const parsed = JSON.parse(exported);
check('export is valid Car Coordinator JSON', parsed.schemaVersion === 7 && parsed.cars.length === 3);

parsed.cars[0].reg = 'ZZ99999';
await page.setInputFiles('#importFile', { name: 'day.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(parsed)) });
await page.click('[data-act="tab"][data-tab="cars"]');
check('import replaces the data', (await page.locator('#tab-cars tbody tr').first().locator('[data-field="reg"]').inputValue()) === 'ZZ99999');

// --- corrupt and hostile saved data ---
await page.evaluate(() => localStorage.setItem('carcoord:v1', '{not json at all'));
await page.reload({ waitUntil: 'networkidle' });
check('survives corrupt saved data', await page.locator('#notices .notice.warn').isVisible());
check('an unreadable save is load trouble, and its text is kept byte for byte',
  await page.evaluate(() => Store.loadTrouble() === true && Store.savedText() === '{not json at all'));

await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: 'not-a-date', labels: 'nope', cars: [{ id: 'c1', reg: 'DD44444' }],
  positions: [{ id: 'p1', name: 'Spot 9' }],
  routes: [{ id: 'r1', name: '1', carId: 'ghost', positionId: 'p1', driver: 'Kept' }],
})));
await page.reload({ waitUntil: 'networkidle' });
check('repairs a dangling car reference', (await page.locator('#tab-plan tbody tr').first().locator('[data-field="carId"]').inputValue()) === '');
check('keeps the good fields while repairing', (await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue()) === 'Kept');
check('a repaired but usable save is no load trouble', await page.evaluate(() => Store.loadTrouble() === false));

// --- data saved by the previous version (no round, no roster) ---
// The fields v1 never wrote must arrive at their defaults, quietly: a leader
// opening the new build on Monday should see nothing at all happen.
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], cars: [{ id: 'c1', reg: 'AA11111' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [{ id: 'r1', name: '1', driver: 'Kept', carId: 'c1', positionId: 'p1' }],
})));
await page.reload({ waitUntil: 'networkidle' });
check('v1 data loads with no repair notice', (await page.locator('#notices .notice').count()) === 0, await page.locator('#notices').innerText());
check('v1 data gains round, drivers and driver groups', await page.evaluate(() =>
  state.routes.every((r) => r.round === '') && Array.isArray(state.drivers) && state.drivers.length === 0
  && Array.isArray(state.driverGroups) && state.driverGroups.length === 0));

// --- data saved by the build before templates (v2) ---
// Same story one version on: the plan a leader already has must open with an
// empty template shelf and nothing to read about it.
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 2, date: nextWorkingDay(), labels: [], cars: [{ id: 'c1', reg: 'AA11111' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [{ id: 'r1', name: '1', driver: 'Kept', carId: 'c1', positionId: 'p1', round: '2' }],
  drivers: [{ id: 'd1', name: 'Kept', available: true }], driverGroups: [],
})));
await page.reload({ waitUntil: 'networkidle' });
check('v2 data loads with only the empty Monday to Friday templates, and no repair notice',
  (await page.evaluate(() => state.templates.map((t) => `${t.name}:${t.routes.length}`).join() === 'Monday:0,Tuesday:0,Wednesday:0,Thursday:0,Friday:0'))
  && (await page.locator('#notices .notice').count()) === 0, await page.locator('#notices').innerText());

// A template is stored state like any other, so it goes through the same
// repair: a car deleted since it was saved must not come back as a ghost id.
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 2, date: nextWorkingDay(), labels: [], cars: [{ id: 'c1', reg: 'AA11111' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [{ id: 'r1', name: '1' }],
  templates: [{ id: 't1', name: 'Monday', weekday: 'whenever', routes: [
    { name: '1', driver: 'Kept', carId: 'gone', positionId: 'p1', round: '2' },
    { name: '2', driver: 'Kept too', carId: 'c1', positionId: 'p1' },
  ] }],
})));
await page.reload({ waitUntil: 'networkidle' });
check('a template keeps its routes but loses a car that is gone', await page.evaluate(() => {
  const t = state.templates[0];
  return t.routes.length === 2 && t.routes[0].carId === '' && t.routes[0].driver === 'Kept'
    && t.routes[1].carId === 'c1' && t.routes[0].round === '2' && t.routes[1].round === '';
}));
check('and says so once, not once per route',
  (await page.locator('#notices .notice.info').innerText()).includes('the Monday template pointed at a car that is gone'),
  await page.locator('#notices').innerText());
check('a weekday that is not a day is no weekday at all', await page.evaluate(() => state.templates[0].weekday === ''));

await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({ schemaVersion: 99, date: '2026-01-01', cars: [], positions: [], labels: [], routes: [] })));
await page.reload({ waitUntil: 'networkidle' });
check('warns about data from a newer version', (await page.locator('#notices .notice.warn').innerText()).includes('newer version'));
check('and a save from a newer version is load trouble', await page.evaluate(() => Store.loadTrouble() === true));

await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- the round inside a spot's name: the plan, before anything is written ---
// spotRoundPlan() is the whole migration as data. It is what the offer reads
// out and what applying it works from, so it is worth pinning down on its own:
// a merge, a round someone typed by hand, and two spots that disagree.
const fixture = {
  positions: [
    { id: 'p1', name: 'Spot 1/1', multi: false, labelId: '', note: '' },
    { id: 'p2', name: 'Spot 1/2', multi: true, labelId: 'L1', note: 'lift parked in it' },
    { id: 'p3', name: 'Spot 2/1', multi: false, labelId: '', note: '' },
    { id: 'p4', name: 'Garage', multi: true, labelId: '', note: '' },
  ],
  routes: [
    { id: 'r1', name: '1', positionId: 'p1', round: '' },        // gains round 1
    { id: 'r2', name: '2', positionId: 'p2', round: '' },        // gains round 2, and moves to p1
    { id: 'r3', name: '3', positionId: 'p2', round: '3' },       // keeps the 3 someone typed
    { id: 'r4', name: '4', positionId: 'p4', round: '' },        // the Garage is not touched at all
  ],
  templates: [{ id: 't1', name: 'Monday', routes: [{ positionId: 'p2', round: '' }, { positionId: 'p4', round: '' }] }],
};
const planned = await page.evaluate((fx) => {
  const before = JSON.stringify(fx);
  const plan = spotRoundPlan(fx);
  return {
    untouched: JSON.stringify(fx) === before,
    spots: plan.spots.map((s) => ({ name: s.name, keepId: s.keepId, keepName: s.keepName, round: s.round, absorbed: s.absorbed.map((a) => a.name), conflicts: s.conflicts })),
    movesTo: plan.moveTo.get('p2'),
    garageTouched: plan.roundFrom.has('p4') || plan.moveTo.has('p4'),
    routes: plan.routes,
    templates: plan.templates,
    // Nothing to split out: the answer on every PC that started after this
    // shipped, and the reason the offer stays quiet there.
    quiet: spotRoundPlan({ positions: [{ id: 'z', name: 'Spot 1' }, { id: 'y', name: 'Garage' }], routes: [] }).spots.length,
  };
}, fixture);
check('the plan describes itself without touching the state it read', planned.untouched);
check('two spots to split, and the Garage is left out of it', planned.spots.length === 2 && !planned.garageTouched, JSON.stringify(planned.spots));
check('the lowest round keeps the position, the rest merge into it',
  planned.spots[0].name === 'Spot 1' && planned.spots[0].keepId === 'p1' && planned.spots[0].round === '1'
  && planned.spots[0].absorbed.join() === 'Spot 1/2' && planned.movesTo === 'p1', JSON.stringify(planned.spots[0]));
check('and the settings the merge has to decide are named, not resolved in silence',
  planned.spots[0].conflicts.join(', ') === '"many cars", the status, the note', planned.spots[0].conflicts.join(', '));
check('a spot with nothing to merge into it is still split', planned.spots[1].keepName === 'Spot 2/1' && planned.spots[1].name === 'Spot 2' && !planned.spots[1].absorbed.length);
check('routes: two gain the round their spot spelled out, one keeps the round it was given',
  planned.routes.filled === 2 && planned.routes.kept === 1, JSON.stringify(planned.routes));
check('a saved template migrates with the plan', planned.templates.length === 1 && planned.templates[0].name === 'Monday' && planned.templates[0].filled === 1, JSON.stringify(planned.templates));
check('and a fleet with no round in any name has nothing to offer', planned.quiet === 0);

// "Spot 1" and "Spot 1/2" side by side have to end as one spot, not two of
// one name: two positions of one name is what makes a share code blank the
// position on every route. The one already named "Spot 1" is the survivor —
// it is the name the leader keeps, and its routes have no round to gain.
const already = await page.evaluate(() => {
  const plan = spotRoundPlan({
    positions: [{ id: 'q1', name: 'Spot 1', multi: false, labelId: '', note: '' }, { id: 'q2', name: 'Spot 1/2', multi: false, labelId: '', note: '' }],
    routes: [{ id: 'r1', positionId: 'q1', round: '' }, { id: 'r2', positionId: 'q2', round: '' }],
  });
  const s = plan.spots[0];
  return { spots: plan.spots.length, keepId: s.keepId, name: s.name, round: s.round, absorbed: s.absorbed.map((a) => a.id), routes: plan.routes };
});
check('a spot that already has the plain name absorbs the numbered one',
  already.spots === 1 && already.keepId === 'q1' && already.name === 'Spot 1' && already.absorbed.join() === 'q2', JSON.stringify(already));
check('and its own routes are left alone, rather than being given a round out of nowhere',
  already.round === null && already.routes.filled === 1 && already.routes.kept === 0, JSON.stringify(already.routes));

// --- the offer: the list, spelled out, before anything is written ---
// Data as a leader who started before this change still has it: the round
// baked into the spot name, two of those names meaning one spot, and a round
// already typed onto one route by hand.
const oldNames = {
  schemaVersion: 3, date: PLAN_DAY, qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Out of service', color: '#c62828' }],
  cars: [{ id: 'c1', reg: 'AA11111', labelId: '', note: '' }],
  positions: [
    { id: 'p1', name: 'Spot 1/1', multi: false, labelId: '', note: '' },
    { id: 'p2', name: 'Spot 1/2', multi: true, labelId: 'L1', note: 'pallet jack in it' },
    { id: 'p3', name: 'Garage', multi: true, labelId: '', note: '' },
  ],
  routes: [
    { id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p1', round: '', highlight: false, gapBefore: false },
    { id: 'r2', name: '2', driver: 'Bo', carId: '', positionId: 'p2', round: '', highlight: false, gapBefore: false },
    { id: 'r3', name: '3', driver: 'Cai', carId: '', positionId: 'p2', round: '4', highlight: false, gapBefore: false },
    { id: 'r4', name: '4', driver: 'Dee', carId: '', positionId: 'p3', round: '', highlight: false, gapBefore: false },
  ],
  drivers: [], driverGroups: [],
  templates: [{ id: 't1', name: 'Monday', weekday: '', routes: [{ name: '1', driver: 'Ana', carId: 'c1', positionId: 'p2', round: '', highlight: false, gapBefore: false }] }],
};
const loadOldNames = async (pg) => {
  await pg.evaluate((plan) => localStorage.setItem('carcoord:v1', JSON.stringify(plan)), oldNames);
  await pg.reload({ waitUntil: 'networkidle' });
};
await loadOldNames(page);
const offer = page.locator('#notices .notice.warn');
check('old spot names raise the offer', (await offer.count()) === 1 && (await offer.locator('[data-act="split-rounds"]').innerText()) === 'Split the rounds out', await page.locator('#notices').innerText());
const offerLines = await offer.locator('li').allInnerTexts();
check('it names every spot, old name to new, with the round it carried',
  offerLines[0] === 'Spot 1/1 → Spot 1, round 1' && offerLines[1] === 'Spot 1/2 → Spot 1, round 2 — the same Spot 1: two spots become one',
  offerLines.slice(0, 2).join(' | '));
check('and says nothing about the spot it is not touching', !offerLines.join(' ').includes('Garage'));
check('the counts separate a round it fills in from a round someone typed',
  offerLines.some((l) => l === '2 routes have their rounds filled in from the spot name.')
  && offerLines.some((l) => l.startsWith('1 route already has a round typed in and is left exactly as it is')),
  offerLines.join(' | '));
check('a saved template is counted too, by name', offerLines.some((l) => l === 'The Monday template moves with the plan: 1 route filled in.'), offerLines.join(' | '));
check('the merge conflict is named, and so is what wins',
  offerLines.some((l) => l === 'Spot 1/1 and Spot 1/2 do not agree about "many cars", the status and the note. Spot 1 keeps what Spot 1/1 has — the lowest round wins.'),
  offerLines.join(' | '));
check('it tells both PCs to do this before swapping codes again', offerLines.some((l) => l.includes('before swapping share codes again')));

// Dismissing is not an answer, and must cost nothing: the saved data has to
// come back byte for byte, because the offer is raised again next time.
const savedBefore = await page.evaluate(() => localStorage.getItem('carcoord:v1'));
await offer.locator('[data-act="dismiss"]').click();
check('dismissing takes the question away', (await page.locator('#notices .notice').count()) === 0);
check('and leaves the saved data byte for byte as it was', (await page.evaluate(() => localStorage.getItem('carcoord:v1'))) === savedBefore);
await page.reload({ waitUntil: 'networkidle' });
check('the question comes back on the next load', (await page.locator('#notices .notice.warn [data-act="split-rounds"]').count()) === 1);

// --- applying it: exactly the plan that was shown, and nothing besides ---
// The page is still on the offer raised above, so this is the leader's own
// route into it: read the list, press the button.
await page.locator('[data-act="split-rounds"]').click();
const done = await page.evaluate(() => ({
  positions: state.positions.map((p) => [p.id, p.name, p.multi, p.labelId, p.note].join('|')),
  routes: state.routes.map((r) => [r.id, r.positionId, r.round].join('|')),
  template: state.templates[0].routes.map((r) => [r.positionId, r.round].join('|')),
  offers: notices.filter((n) => n.offer).length,
  backup: Store.backups()[0].label,
}));
check('the two spots are one spot now, and the Garage is untouched',
  done.positions.join(' / ') === 'p1|Spot 1|false|| / p3|Garage|true||', done.positions.join(' / '));
check('every route on either name stands on the survivor',
  done.routes.slice(0, 3).every((r) => r.split('|')[1] === 'p1'), done.routes.join(' / '));
check('a blank round is filled in from the name the route stood on',
  done.routes[0] === 'r1|p1|1' && done.routes[1] === 'r2|p1|2', done.routes.join(' / '));
check('a round someone typed is left exactly as it was', done.routes[2] === 'r3|p1|4', done.routes[2]);
check('a route on a spot with no round in its name is not touched at all', done.routes[3] === 'r4|p3|', done.routes[3]);
check('the saved template moved with the plan', done.template.join() === 'p1|2', done.template.join());
check('the question is answered and gone', done.offers === 0);
check('and the report says what was done', (await page.locator('#notices .notice.info').innerText()).includes('2 routes had the round filled in'), await page.locator('#notices .notice.info').innerText());
check('a backup was taken first, named for what it was taken before', done.backup === 'Splitting the round out of the spot names', done.backup);

// The point of the whole exercise: the paper sheet is unchanged. "Spot 1"
// packed in round 1 prints as "Spot 1/1", exactly as the old name did.
await page.click('[data-act="tab"][data-tab="preview"]');
const splitSheet = await page.locator('#sheet').innerText();
check('the printed sheet reads exactly as it did before the split',
  splitSheet.includes('Spot 1/1') && splitSheet.includes('Spot 1/2') && splitSheet.includes('Spot 1/4'), splitSheet.split('\n').slice(0, 6).join(' / '));

await page.reload({ waitUntil: 'networkidle' });
check('the offer does not come back once there is nothing to split', (await page.locator('#notices .notice').count()) === 0, await page.locator('#notices').innerText());

// One click in Backups undoes the lot. It is the only way back, so it is
// worth a check of its own rather than trusting the label.
await page.click('[data-act="tab"][data-tab="data"]');
const undoSplit = page.locator('[data-act="restore"]').first();
await undoSplit.click();
await undoSplit.click();                              // two-click confirm
check('restoring the backup brings the old names, and the routes, back', await page.evaluate(() =>
  state.positions.map((p) => p.name).join() === 'Spot 1/1,Spot 1/2,Garage'
  && state.routes.map((r) => `${r.positionId}:${r.round}`).join() === 'p1:,p2:,p2:4,p3:'));

// --- sharing between two PCs ---
// Seed a plan on "PC A", copy the code, and load it on a fresh profile that
// has its own ids for everything: the payload must survive that.
const planA = {
  schemaVersion: 2, date: PLAN_DAY,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a' }],
  drivers: [{ id: 'd1', name: 'Ana', available: true }, { id: 'd2', name: 'Bo', available: false }],
  driverGroups: [{ id: 'g1', name: 'Monday', driverIds: ['d1'] }],
  cars: [{ id: 'a1', reg: 'AA11111', labelId: '', note: '' }, { id: 'a2', reg: 'BB22222', labelId: 'L1', note: 'back Friday' }],
  positions: [{ id: 'q1', name: 'Spot 1', multi: false, labelId: '', note: '' }, { id: 'q2', name: 'Garage', multi: true, labelId: '', note: '' }],
  routes: [
    { id: 'x1', name: '1', driver: 'Ana', carId: 'a1', positionId: 'q1', round: '2', highlight: true, gapBefore: false },
    { id: 'x2', name: 'HAU 1', driver: 'Bo', carId: 'a2', positionId: 'q2', highlight: false, gapBefore: true },
  ],
};
await page.evaluate((d) => localStorage.setItem('carcoord:v1', JSON.stringify(d)), planA);
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="data"]');
const dayCode = await copyCode(page, 'day');
check('day-plan code is tagged and compact', dayCode.startsWith('CC1.') && dayCode.length < 400, `${dayCode.length} chars`);

const allCode = await copyCode(page, 'all');
check('everything code is longer than the day plan', allCode.length > dayCode.length);

// The round is per route, so it rides with the day plan — and it has to ride
// where a build that predates it will not trip over it: appended after the
// flags, with the version tag left at 1.
const shape = await page.evaluate(async (code) => {
  const { share, error } = await Share.decode(code);
  return error ? { error } : { v: share.v, row: share.r[0], hasRoster: 'dr' in share };
}, dayCode);
check('the day-plan payload is still v1, with the round appended after the flags',
  shape.v === 1 && shape.row.length === 6 && shape.row[4] === 1 && shape.row[5] === '2',
  shape.error || JSON.stringify(shape.row));
check('and it does not carry the roster', shape.hasRoster === false);
const allShape = await page.evaluate(async (code) => {
  const { share } = await Share.decode(code);
  return { drivers: share.dr, groups: share.dg };
}, allCode);
check('"everything" carries the roster and the groups by name',
  allShape.drivers.length === 2 && allShape.groups[0][0] === 'Monday' && allShape.groups[0][1][0] === 'Ana',
  JSON.stringify(allShape));

// A code made before rounds existed has five slots per route. It must load,
// not throw, and leave the round blank.
const oldCode = await page.evaluate(() => {
  const json = JSON.stringify({ v: 1, d: '2026-09-18', r: [['1', 'Ana', '', 'Spot 1', 0]], m: [] });
  return 'CC1U.' + btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
});
const oldRead = await page.evaluate(async (code) => {
  const { share, error } = await Share.decode(code);
  if (error) return { error };
  const { state: next, day } = Share.apply(state, share, { mode: 'day', addMissing: true });
  const got = next.routes.filter((r) => r.date === day);
  return { routes: got.length, round: got[0].round, driver: got[0].driver, day };
}, oldCode);
check('a code from before rounds existed still loads, with a blank round',
  oldRead.round === '' && oldRead.driver === 'Ana' && oldRead.routes === 1, oldRead.error || JSON.stringify(oldRead));

// --- no QR anywhere ---
// planA has no qrOnSheet, which every build up to 0.3.0 read as "on". The QR
// is gone for good: nothing on the sheet, no switch, no encoder, no tag.
await page.click('[data-act="tab"][data-tab="preview"]');
await page.waitForSelector('#sheet table');
check('the printed sheet carries no QR code', (await page.locator('#sheet .qr').count()) === 0);
await page.click('[data-act="tab"][data-tab="data"]');
check('the Data tab has no QR switch', (await page.locator('[data-field="qrOnSheet"]').count()) === 0);
check('no QR encoder is loaded', await page.evaluate(() => typeof QR === 'undefined'));
check('no qr.js script tag', await page.evaluate(() => ![...document.scripts].some((t) => /(^|\/)qr\.js/.test(t.getAttribute('src') || ''))));

// "PC B": different ids, one car in common, one it has never seen.
const pcB = await browser.newContext();
const b = await pcB.newPage();
const bErrors = [];
b.on('console', (m) => m.type() === 'error' && bErrors.push(m.text()));
b.on('pageerror', (e) => bErrors.push(String(e)));
await b.goto(base, { waitUntil: 'networkidle' });
await b.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], routes: [],
  cars: [{ id: 'zzz', reg: 'aa11111', labelId: '', note: '' }],        // same car, different id AND case
  positions: [{ id: 'yyy', name: 'Spot 1', multi: false, labelId: '', note: '' }],
  drivers: [{ id: 'dl', name: 'Local Only', available: true }], driverGroups: [],
})));
await b.reload({ waitUntil: 'networkidle' });
await b.click('[data-act="tab"][data-tab="data"]');
await readCode(b, dayCode);
const preview = await b.locator('#shareDlg').innerText();
check('preview names the date and route count', preview.includes(PLAN_DMY) && preview.includes('2 routes'));
check('preview flags what PC B is missing', preview.includes('BB22222') && preview.includes('Garage'));
await b.click('[data-act="share-apply"]');

await b.click('[data-act="tab"][data-tab="plan"]');
const rowsB = b.locator('#tab-plan tbody tr');
check('both routes arrived', (await rowsB.count()) === 2);
check('driver came across', (await rowsB.first().locator('[data-field="driver"]').inputValue()) === 'Ana');
// The round is part of the day plan, so a day-plan code carries it. Before
// this it was dropped in silence, wiping the round on every route of any list
// that was loaded — including one made minutes earlier on the same PC.
check('the round came across too', (await rowsB.first().locator('[data-field="round"]').inputValue()) === '2');
const carSel = rowsB.first().locator('[data-field="carId"]');
check('matched the car it already had, case-insensitively', (await carSel.inputValue()) === 'zzz');
check('added the car it did not have', (await rowsB.nth(1).locator('[data-field="carId"] option:checked').innerText()).includes('BB22222'));
await b.click('[data-act="tab"][data-tab="preview"]');
const sheetB = await b.locator('#sheet').innerText();
check('the pink row and the gap survived', (await b.locator('#sheet tr.hl').count()) === 1 && (await b.locator('#sheet tr.spacer').count()) === 1);
check('sheet on PC B shows the shared date', sheetB.includes(PLAN_DMY));
check('the printed sheet on PC B carries the round', sheetB.includes('Spot 1/2'));
await b.click('[data-act="tab"][data-tab="drivers"]');
check('a day plan leaves the roster where it was', (await b.locator('#tab-drivers tbody tr').count()) === 1);

// "Everything" mode carries the car notes and labels too.
await b.click('[data-act="tab"][data-tab="data"]');
await readCode(b, allCode);
await b.check('#shareDlg input[value="all"]');
await b.click('[data-act="share-apply"]');
await b.click('[data-act="tab"][data-tab="cars"]');
const bbRow = b.locator('#tab-cars tbody tr', { has: b.locator('[data-field="reg"][value="BB22222"]') });
check('everything mode brings the note across', (await bbRow.locator('[data-field="note"]').inputValue()) === 'back Friday');
check('everything mode brings the label across', (await bbRow.locator('.chip.on').innerText()) === 'Workshop');
await b.click('[data-act="tab"][data-tab="drivers"]');
check('everything mode brings the roster across, merged with the local one',
  (await b.locator('#tab-drivers tbody tr').count()) === 3);
check('including who was away', (await b.locator('#tab-drivers tbody tr', { has: b.locator('[data-field="name"][value="Bo"]') }).locator('[data-act="toggle"]').innerText()) === 'Away');
check('and the group, with its members matched back by name',
  (await b.locator('#tab-drivers .group').count()) === 1
  && (await b.locator('#tab-drivers .group .chip.on').allInnerTexts()).join() === 'Ana',
  (await b.locator('#tab-drivers .group .chip.on').allInnerTexts()).join());

// A share link does the same thing on arrival.
const pcC = await browser.newContext();
const c = await pcC.newPage();
c.on('pageerror', (e) => bErrors.push(String(e)));
await c.goto(base + '#d=' + encodeURIComponent(dayCode), { waitUntil: 'networkidle' });
await c.waitForSelector('#shareDlg[open]');
check('a share link opens the same dialog', (await c.locator('#shareDlg').innerText()).includes('2 routes'));
check('the link is cleared from the address bar', !(await c.evaluate(() => location.hash)));
await c.click('[data-act="share-apply"]');
await c.click('[data-act="tab"][data-tab="plan"]');
check('link import lands the plan', (await c.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue()) === 'Ana');

// Damaged and foreign codes fail politely.
await b.click('[data-act="tab"][data-tab="data"]');
await readCode(b, dayCode.slice(0, -8) + 'XXXXXXXX');
await b.waitForSelector('#notices .notice.warn');
check('a damaged code is rejected, not swallowed', (await b.locator('#notices .notice.warn').last().innerText()).includes('damaged'));
await readCode(b, 'just some text someone pasted');
await b.waitForFunction(() => /CC1\./.test([...document.querySelectorAll('#notices .notice.warn')].pop()?.innerText || ''));
check('an unrelated paste is rejected', (await b.locator('#notices .notice.warn').last().innerText()).includes('CC1.'));
check('no console errors on PC B or C', bErrors.length === 0, bErrors.join(' | '));

await pcB.close();
await pcC.close();

// --- the case the whole pack exists for: one PC splits, the other has not ---
// Positions travel between PCs by name, so the two managers have to migrate
// before they swap codes again: while one says "Spot 1" and the other still
// calls it "Spot 1/1", the routes arrive with no position at all. That is
// what the offer warns about, and it is worth failing here on purpose so the
// warning cannot quietly stop being true.
const oldNamesB = {
  schemaVersion: 3, date: PLAN_DAY, qrOnSheet: false, labels: [],
  cars: [{ id: 'bc1', reg: 'AA11111', labelId: '', note: '' }],
  positions: [
    { id: 'b1', name: 'Spot 1/1', multi: false, labelId: '', note: '' },
    { id: 'b2', name: 'Spot 1/2', multi: false, labelId: '', note: '' },
    { id: 'b3', name: 'Garage', multi: true, labelId: '', note: '' },
  ],
  routes: [], drivers: [], driverGroups: [], templates: [],
};
const pcSplit = await browser.newContext();
const one = await pcSplit.newPage();
one.on('pageerror', (e) => bErrors.push(String(e)));
await one.goto(base, { waitUntil: 'networkidle' });
await loadOldNames(one);
await one.locator('[data-act="split-rounds"]').click();
await one.click('[data-act="tab"][data-tab="data"]');
const splitCode = await copyCode(one, 'day');

const pcBehind = await browser.newContext();
const two = await pcBehind.newPage();
two.on('pageerror', (e) => bErrors.push(String(e)));
await two.goto(base, { waitUntil: 'networkidle' });
await two.evaluate((plan) => localStorage.setItem('carcoord:v1', JSON.stringify(plan)), oldNamesB);
await two.reload({ waitUntil: 'networkidle' });
await two.click('[data-act="tab"][data-tab="data"]');
await readCode(two, splitCode);
check('the PC that has not split is told the spot is one it has never heard of',
  (await two.locator('#shareDlg').innerText()).includes('1 position you do not have (Spot 1)'), await two.locator('#shareDlg').innerText());
await two.uncheck('#shareAdd');
await two.click('[data-act="share-apply"]');
check('and the list lands with the position blank on every route that used it',
  (await two.locator('#notices .notice.info').last().innerText()).includes('Left blank: Spot 1'), await two.locator('#notices').innerText());
check('which is three routes with nowhere to pack',
  (await two.evaluate(() => state.routes.filter((r) => !r.positionId).length)) === 3,
  await two.evaluate(() => JSON.stringify(state.routes.map((r) => r.positionId))));

// Now PC B takes the same offer, and the same code lands properly.
await two.reload({ waitUntil: 'networkidle' });
await two.locator('[data-act="split-rounds"]').click();
await two.click('[data-act="tab"][data-tab="data"]');
await readCode(two, splitCode);
check('once both have split, the code says nothing is missing',
  !(await two.locator('#shareDlg').innerText()).includes('do not have'), await two.locator('#shareDlg').innerText());
await two.click('[data-act="share-apply"]');
check('and every route lands on the spot this PC already had, with its round',
  (await two.evaluate(() => state.routes.map((r) => `${r.positionId}:${r.round}`).join())) === 'b1:1,b1:2,b1:4,b3:',
  await two.evaluate(() => state.routes.map((r) => `${r.positionId}:${r.round}`).join()));

await one.click('[data-act="tab"][data-tab="preview"]');
await two.click('[data-act="tab"][data-tab="preview"]');
check('so both PCs print the same sheet, reading exactly as the pillar list always did',
  (await two.locator('#sheet').innerText()) === (await one.locator('#sheet').innerText()),
  (await two.locator('#sheet').innerText()).split('\n').slice(0, 4).join(' / '));
await pcSplit.close();
await pcBehind.close();

await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- the plan and the banner must never disagree ---
// Duplicate route ids come from imported files; identifying rows by id made
// the banner count clashes that no row was flagged for.
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(),
  labels: [{ id: 'L1', name: '', color: '#6a1b9a' }],
  cars: [{ id: 'c1', reg: 'AA11111', labelId: 'L1' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [
    { id: 'dup', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p1' },
    { id: 'dup', name: '', driver: 'Bo', carId: 'c1', positionId: 'p1' },
  ],
})));
await page.reload({ waitUntil: 'networkidle' });
const banner = await page.locator('#tab-plan .problems').innerText();
check('duplicate route ids still flag both rows', (await page.locator('#tab-plan tbody tr.warn').count()) === 2);
check('the banner counts routes, not sentences', banner.includes('2 routes to look at'), banner.split('\n')[0]);
check('a blank route name does not dangle', !/\(1, \)|route 1, $/m.test(banner), banner);
check('a nameless status still says something', banner.includes('a status with no name'), banner);
const carOption = await page.locator('#tab-plan tbody tr').first().locator('[data-field="carId"] option:checked').innerText();
check('the dropdown shows the mark even with a blank label name', carOption.includes('status with no name'), carOption);

// --- the car counters partition the fleet ---
await page.click('[data-act="tab"][data-tab="cars"]');
const counts = (await page.locator('#tab-cars .counts').innerText()).match(/\d+/g).map(Number);
check('on a route + free + parked equals the fleet', counts[0] + counts[1] + counts[2] === 1, JSON.stringify(counts));

// --- a shared position survives a day-plan-only share ---
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], cars: [{ id: 'c1', reg: 'AA11111' }],
  positions: [{ id: 'p1', name: 'Garage', multi: true }],
  routes: [
    { id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p1' },
    { id: 'r2', name: '2', driver: 'Bo', carId: '', positionId: 'p1' },
    { id: 'r3', name: '3', driver: 'Cai', carId: '', positionId: 'p1' },
  ],
})));
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="data"]');
const garageCode = await copyCode(page, 'day');

const pcD = await browser.newContext();
const d = await pcD.newPage();
d.on('pageerror', (e) => bErrors.push(String(e)));
await d.goto(base, { waitUntil: 'networkidle' });
await d.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], cars: [], positions: [], routes: [],
})));
await d.reload({ waitUntil: 'networkidle' });
await d.click('[data-act="tab"][data-tab="data"]');
await readCode(d, garageCode);
await d.click('[data-act="share-apply"]');
await d.click('[data-act="tab"][data-tab="plan"]');
check('a shared position stays shared after a day-plan import', (await d.locator('#tab-plan .problems').count()) === 0,
  await d.locator('#tab-plan .problems').innerText().catch(() => ''));
await d.click('[data-act="tab"][data-tab="positions"]');
check('and it arrives with Many cars ticked', await d.locator('#tab-positions [data-field="multi"]').first().isChecked());
await pcD.close();

// --- damaged saved data must not masquerade as a first run ---
// A scalar in the key used to be silently swallowed: no notice, and the
// linked save file was never consulted because the key still existed.
for (const bad of ['42', '"hello"', 'true', 'null', '[]', '{oops']) {
  await page.evaluate((v) => localStorage.setItem('carcoord:v1', v), bad);
  await page.reload({ waitUntil: 'networkidle' });
  check(`damaged save (${bad}) is reported, not swallowed`, (await page.locator('#notices .notice.warn').count()) === 1);
}

// --- a hostile imported file cannot execute or brick the app ---
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], positions: [{ id: 'p1', name: 'Spot 1' }],
  cars: [{ id: '"><img src=x onerror="window.__pwned=1">', reg: 'AA11111' }],
  routes: [{ id: 'r1', name: '1', carId: '"><img src=x onerror="window.__pwned=1">', positionId: 'p1' }],
})));
await page.reload({ waitUntil: 'networkidle' });
const injected = await page.evaluate(() => ({ pwned: !!window.__pwned, imgs: document.querySelectorAll('#tab-plan img').length }));
check('an id from an imported file cannot inject markup', !injected.pwned && injected.imgs === 0, JSON.stringify(injected));

await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [], positions: [],
  cars: [{ id: '__proto__', reg: 'AA11111' }],
  routes: [{ id: 'r1', name: '1', carId: '__proto__' }],
})));
await page.reload({ waitUntil: 'networkidle' });
check('a car id of __proto__ does not brick the app', (await page.locator('#tab-plan tbody tr').count()) === 1);

// --- the screen warns, the paper does not ---
// Warnings belong before printing. The printed sheet shows the plan, its pink
// row and its gap, and the lists under it, and nothing that argues with it.
// c3 and p3 raise no screen warning: a marked position only warns when a route
// uses it.
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a' }],
  cars: [{ id: 'c1', reg: 'AA11111', labelId: '' }, { id: 'c2', reg: 'BB22222', labelId: 'L1' }, { id: 'c3', reg: 'CC33333', labelId: '' }],
  positions: [{ id: 'p1', name: 'Spot 1', multi: false }, { id: 'p2', name: 'Garage', multi: true }, { id: 'p3', name: 'Spot 9', labelId: 'L1' }],
  routes: [
    { id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p1' },
    { id: 'r2', name: '2', driver: 'Bo', carId: 'c1', positionId: 'p1', gapBefore: true },
    { id: 'r3', name: '3', driver: 'Cai', carId: 'c2', positionId: 'p2', highlight: true },
  ],
})));
await page.reload({ waitUntil: 'networkidle' });
const clashScreen = await page.locator('#tab-plan .problems').innerText().catch(() => '');
check('the day plan names the doubled car', clashScreen.includes('AA11111 is on 2 routes'), clashScreen);
check('the day plan names the doubled spot', clashScreen.includes('Spot 1 is taken by 2 routes'), clashScreen);
check('the day plan names the car that should be in the workshop', clashScreen.includes('BB22222 is marked Workshop'), clashScreen);
check('the day plan stripes the rows involved', (await page.locator('#tab-plan tbody tr.warn').count()) === 3);
check('a shared Garage is not called a clash', !clashScreen.includes('Garage is taken'));
await page.click('[data-act="tab"][data-tab="preview"]');
const clashSheet = await page.locator('#sheet').innerText();
check('the sheet does not name the doubled car', !clashSheet.includes('is on 2 routes'), clashSheet);
check('the sheet does not name the doubled spot', !clashSheet.includes('is taken by'), clashSheet);
check('the sheet does not name the workshop car as a clash', !clashSheet.includes('is marked Workshop'), clashSheet);
check('the sheet has no Check before posting', !clashSheet.includes('Check before posting'));
check('the sheet has no Positions not available', !clashSheet.includes('Positions not available') && !clashSheet.includes('Spot 9'), clashSheet);
check('the sheet has no warning marks', !clashSheet.includes('!') && (await page.locator('#sheet tr.warn').count()) === 0 && (await page.locator('#sheet .mark').count()) === 0);
check('the sheet keeps its pink row and its gap', (await page.locator('#sheet tr.hl').count()) === 1 && (await page.locator('#sheet tr.spacer').count()) === 1);
check('the sheet lists the free car', /Free cars\s*CC33333/.test(clashSheet), clashSheet);

// --- Cars not available: parked cars whose label has Show on printout ticked ---
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 5, date: nextWorkingDay(), qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a', onSheet: false }, { id: 'L2', name: 'No fuel card', color: '#1565c0', onSheet: false }],
  cars: [
    { id: 'c1', reg: 'PK11111', labelId: 'L1', note: 'Brakes' },   // parked, its label about to be ticked
    { id: 'c2', reg: 'PK22222', labelId: 'L2' },                   // parked, its label left unticked
    { id: 'c3', reg: 'PK33333', labelId: '' },                     // parked, no label
    { id: 'c4', reg: 'PK44444', labelId: 'L1' },                   // on a route, its label ticked
  ],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [{ id: 'r1', name: '1', driver: 'Ana', carId: 'c4', positionId: 'p1' }],
})));
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="labels"]');
check('the Labels tab has a Printout column, unticked', (await page.locator('#tab-labels thead th', { hasText: 'Printout' }).count()) === 1
  && (await page.locator('#tab-labels [data-field="onSheet"]:checked').count()) === 0);
await page.locator('#tab-labels [data-kind="label"][data-id="L1"][data-field="onSheet"]').check();
await page.reload({ waitUntil: 'networkidle' });
await page.click('[data-act="tab"][data-tab="labels"]');
check('the tick survives a reload', await page.locator('#tab-labels [data-id="L1"][data-field="onSheet"]').isChecked()
  && !(await page.locator('#tab-labels [data-id="L2"][data-field="onSheet"]').isChecked()));
// From the keyboard: Space ticks it and the focus stays, so Tab goes on to
// the same row's buttons rather than back to the top of the tab.
await page.locator('#tab-labels [data-id="L1"][data-field="onSheet"]').focus();
await page.keyboard.press('Space');
const afterSpace = await page.evaluate(() => ({
  on: document.activeElement?.matches('[data-kind="label"][data-id="L1"][data-field="onSheet"]'),
  ticked: state.labels.find((l) => l.id === 'L1').onSheet,
}));
await page.keyboard.press('Tab');
const afterTab = await page.evaluate(() => {
  const a = document.activeElement;
  return { button: a?.tagName === 'BUTTON', row: a?.closest('tr')?.querySelector('[data-field="onSheet"]')?.dataset.id };
});
check('Space on a tick keeps the focus on it', afterSpace.on && afterSpace.ticked === false, JSON.stringify(afterSpace));
check('and Tab goes on to that label\'s buttons', afterTab.button && afterTab.row === 'L1', JSON.stringify(afterTab));
await page.keyboard.press('Shift+Tab');
await page.keyboard.press('Space');
check('Space again ticks it back', await page.evaluate(() => state.labels.find((l) => l.id === 'L1').onSheet === true));
await page.click('[data-act="tab"][data-tab="preview"]');
const lists = await page.evaluate(() => ({
  sheet: document.querySelector('#sheet').innerText,
  extra: document.querySelector('#sheet .extra').innerText,
  route: document.querySelector('#sheet tbody').innerText,
}));
check('a parked car with a ticked label is under Cars not available', /Cars not available\s*PK11111: Workshop \(Brakes\)/.test(lists.extra), lists.extra);
check('a parked car whose label is unticked is on neither list', !lists.sheet.includes('PK22222'), lists.extra);
check('a car with no label stays under Free cars', /Free cars\s*PK33333$/.test(lists.extra.trim()), lists.extra);
check('a ticked car on a route shows only on its route row', lists.route.includes('PK44444') && !lists.extra.includes('PK44444'), lists.extra);
await page.click('[data-act="tab"][data-tab="plan"]');

// --- the clash rule is per round, not per spot ---
// The headline feature. Two routes in one spot are a clash only when they are
// packed in the same round; in different rounds that is exactly what rounds
// are for, and warning about it would train the leader to ignore the box.
const spotPlan = (routes) => ({
  schemaVersion: 2, date: PLAN_DAY, qrOnSheet: false, labels: [], cars: [],
  positions: [{ id: 'p1', name: 'Spot 1' }, { id: 'p2', name: 'Garage', multi: true }],
  routes: routes.map(([name, round, positionId], i) => ({ id: `r${i + 1}`, name, driver: '', round, positionId: positionId || 'p1' })),
});
const loadPlan = async (plan) => {
  await page.evaluate((d) => localStorage.setItem('carcoord:v1', JSON.stringify(d)), plan);
  await page.reload({ waitUntil: 'networkidle' });
};
const problemCount = () => page.locator('#tab-plan .problems').count();
const problemText = () => page.locator('#tab-plan .problems').innerText().catch(() => '');
const warnRows = () => page.locator('#tab-plan tbody tr.warn').count();

await loadPlan(spotPlan([['1', '1'], ['2', '2']]));
check('the same spot in two rounds does not warn', (await problemCount()) === 0 && (await warnRows()) === 0, await problemText());
const noteFor = async (row, spot) => (await page.locator('#tab-plan tbody tr').nth(row).locator(`[data-field="positionId"] option`).filter({ hasText: spot }).first().innerText());
check('and the dropdown does not call it taken either', (await noteFor(0, 'Spot 1')) === 'Spot 1', await noteFor(0, 'Spot 1'));

await loadPlan(spotPlan([['1', '2'], ['2', '2']]));
check('the same spot in the same round still warns', (await problemText()).includes('Spot 1 in round 2 is taken by 2 routes (1, 2)'), await problemText());
check('and both rows are flagged', (await warnRows()) === 2);
await page.click('[data-act="tab"][data-tab="preview"]');
check('the printed sheet does not', !(await page.locator('#sheet').innerText()).includes('is taken by'));
await page.click('[data-act="tab"][data-tab="plan"]');

await loadPlan(spotPlan([['1', ''], ['2', '']]));
check('two blank rounds in one spot are still a clash', (await problemText()).includes('Spot 1 is taken by 2 routes (1, 2)'), await problemText());

await loadPlan(spotPlan([['1', ''], ['2', '2']]));
check('a blank round is its own round, not every round', (await problemCount()) === 0, await problemText());

await loadPlan(spotPlan([['1', ' a '], ['2', 'A']]));
check('a stray space or a capital does not silence the warning', (await problemText()).includes('is taken by 2 routes'), await problemText());

await loadPlan(spotPlan([['1', '2', 'p2'], ['2', '2', 'p2']]));
check('a shared spot is still shared, round or no round', (await problemCount()) === 0, await problemText());

// Typing a round has to answer the warning immediately: the leader fixes the
// clash and looks straight at the box to see it go.
await loadPlan(spotPlan([['1', '2'], ['2', '2']]));
const clashRound = page.locator('#tab-plan tbody tr').nth(1).locator('[data-field="round"]');
await clashRound.click();
await page.keyboard.press('End');
await page.keyboard.type('X');
await page.waitForFunction(() => !document.querySelector('#tab-plan .problems'), null, { timeout: 2000 }).catch(() => {});
check('moving a route to another round clears the warning there and then', (await problemCount()) === 0, await problemText());
check('and the caret is still in the round being typed', await page.evaluate(() =>
  document.activeElement.dataset.field === 'round' && document.activeElement.selectionStart === 2));
await page.keyboard.type('Y');
check('so typing simply carries on', (await clashRound.inputValue()) === '2XY');

// --- day templates: saving the plan that gets made again ---
// A template is the route list as it stands minus the date. Saving is not
// destructive; saving over a name already used is, so that one is snapshotted.
// Marked as having had its weekday templates, so the shelf holds only what
// these cases put on it.
const templatePlan = {
  schemaVersion: 2, date: PLAN_DAY, qrOnSheet: false, labels: [], weekdayTemplates: true,
  cars: [{ id: 'c1', reg: 'AA11111' }, { id: 'c2', reg: 'BB22222' }],
  positions: [{ id: 'p1', name: 'Spot 1' }, { id: 'p2', name: 'Spot 2' }],
  routes: [
    { id: 'r1', name: '1', driver: 'Weekday One', carId: 'c1', positionId: 'p1', round: '1', highlight: true },
    { id: 'r2', name: '2', driver: 'Weekday Two', carId: 'c2', positionId: 'p2', round: '2', gapBefore: true },
    { id: 'r3', name: '3' },
  ],
};
await loadPlan(templatePlan);
const shelf = page.locator('#tab-plan .tpl');
await page.fill('#newTemplate', 'Monday');
await page.click('[data-act="save-template"]');
check('saving puts a template on the shelf under the plan',
  (await shelf.count()) === 1 && (await shelf.locator('.tpl-name').innerText()) === 'Monday'
  && (await shelf.locator('[data-act="peek-template"]').innerText()) === '3 routes',
  await shelf.innerText());
check('and says what it saved', (await page.locator('#notices .notice').last().innerText()).includes('Saved Monday: a template of 3 routes'),
  await page.locator('#notices .notice').last().innerText());
check('a template carries every route field the plan does, and no date', await page.evaluate(() => {
  const t = state.templates[0];
  const [one, two] = t.routes;
  return t.routes.length === 3 && !('date' in t) && t.weekday === ''
    && one.driver === 'Weekday One' && one.carId === 'c1' && one.positionId === 'p1'
    && one.round === '1' && one.highlight === true && two.gapBefore === true
    && !('id' in one);                                 // ids are minted on load, not stored
}));

await page.reload({ waitUntil: 'networkidle' });
check('a saved template survives a reload', (await shelf.filter({ has: page.locator('[data-act="ask-template"]') }).locator('.tpl-name').innerText()) === 'Monday'
  && (await shelf.locator('[data-act="ask-template"]').innerText()) === 'Load');

// Saving a name that is already used replaces it: the second Monday is a
// correction of the first, not a second Monday to choose between.
await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').fill('Weekday Changed');
await page.fill('#newTemplate', 'monday');             // the same name, typed differently
await page.click('[data-act="save-template"]');
check('saving the same name again replaces it rather than making a second',
  (await shelf.count()) === 1 && (await page.evaluate(() => state.templates[0].routes[0].driver)) === 'Weekday Changed');
check('and keeps the name it was given rather than the capitals just typed',
  (await page.evaluate(() => state.templates[0].name)) === 'Monday');
check('and says so', (await page.locator('#notices .notice').last().innerText()).includes('Replaced the Monday template'),
  await page.locator('#notices .notice').last().innerText());
await page.click('[data-act="tab"][data-tab="data"]');
// The damaged saves above left a rescue in Archives. The first table on this
// tab must still be Backups: the cards above it are rows, not tables.
check('a rescue is in Archives while the Backups table is read', await page.evaluate(() => Store.archives().some((a) => a.kind === 'rescue')));
check('the template it replaced is in the backups', (await page.locator('#tab-data table tbody').first().innerText()).includes('Replacing the Monday template'));

await page.click('[data-act="tab"][data-tab="plan"]');
const delTemplate = shelf.locator('[data-act="del"]');
await delTemplate.click();
await delTemplate.click();                             // two-click confirm, like every other delete
check('a template can be deleted', (await shelf.count()) === 0);

// A car the template pointed at, deleted from the fleet, must leave the
// template with it — otherwise the next reload repairs a template nobody
// touched, and says so.
await page.fill('#newTemplate', 'Monday');
await page.click('[data-act="save-template"]');
await page.click('[data-act="tab"][data-tab="cars"]');
const delCar = page.locator('#tab-cars tbody tr', { has: page.locator('[data-field="reg"][value="AA11111"]') }).locator('[data-act="del"]');
await delCar.click();
await delCar.click();
check('deleting a car takes it out of the templates too',
  await page.evaluate(() => state.templates[0].routes[0].carId === ''));
await page.reload({ waitUntil: 'networkidle' });
check('so the reload after it has nothing to repair', (await page.locator('#notices .notice').count()) === 0,
  await page.locator('#notices').innerText());

// --- loading a template, behind a confirmation that says what it costs ---
// The only destructive action a click away from the plan. It asks first, in
// words, and snapshots before it writes: everything below is that promise.
const mondayRoutes = [
  { name: '1', driver: 'Weekday One', carId: 'c1', positionId: 'p1', round: '1', highlight: true },
  { name: '2', driver: 'Weekday Two', carId: 'c2', positionId: 'p2', round: '2', gapBefore: true },
  { name: '3' },
];
const plannedToday = { id: 'r9', name: '9', driver: 'Typed This Morning', carId: 'c1', positionId: 'p2', round: '5' };
const withMonday = {
  ...templatePlan,
  labels: [{ id: 'l1', name: 'Workshop', color: '#6a1b9a' }],
  routes: [plannedToday],
  templates: [{ id: 't1', name: 'Monday', weekday: '', routes: mondayRoutes }],
};
await loadPlan(withMonday);
const backupCount = () => page.evaluate(() => Store.backups().length);
const planDrivers = () => page.evaluate(() => state.routes.map((r) => r.driver));
const before = await backupCount();

await page.click('#tab-plan .tpl [data-act="ask-template"]');
check('clicking a template asks before it does anything',
  (await page.locator('#notices .notice.warn').innerText()).includes("Replaces your 1 route with Monday's 3, with their drivers, cars, positions and rounds."),
  await page.locator('#notices .notice.warn').innerText());
check('and the plan is untouched while the question stands',
  JSON.stringify(await planDrivers()) === '["Typed This Morning"]');

await page.click('#notices .notice.warn [data-act="dismiss"]');
check('dismissing the question changes nothing at all',
  (await page.locator('#notices .notice').count()) === 0
  && JSON.stringify(await planDrivers()) === '["Typed This Morning"]'
  && (await backupCount()) === before,
  `${await backupCount()} backups, was ${before}`);

await page.click('#tab-plan .tpl [data-act="ask-template"]');
await page.click('#notices [data-act="load-template"]');
check('loading replaces every route field the template carries', await page.evaluate(() => {
  const [one, two, three] = state.routes;
  return state.routes.length === 3
    && one.driver === 'Weekday One' && one.carId === 'c1' && one.positionId === 'p1'
    && one.round === '1' && one.highlight === true
    && two.gapBefore === true && three.driver === '' && three.carId === ''
    && new Set(state.routes.map((r) => r.id)).size === 3;   // ids minted, not shared
}));
check('the day plan on screen is the template', (await page.locator('#tab-plan tbody tr').count()) === 3
  && (await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue()) === 'Weekday One');
check('a template has no date of its own to bring', (await page.evaluate(() => openDay)) === PLAN_DAY);
check('and the question is answered rather than left on screen',
  (await page.locator('#notices .notice.warn').count()) === 0
  && (await page.locator('#notices .notice.info').innerText()).includes('Loaded the Monday template: 3 routes'));

await page.click('[data-act="tab"][data-tab="data"]');
check('the backup taken before the load is in the Data tab',
  (await page.locator('#tab-data table tbody').first().innerText()).includes('Loading the Monday template'));
const undo = page.locator('[data-act="restore"]').first();
await undo.click();
await undo.click();                                    // two-click confirm
check('and restoring it brings back the plan that was replaced',
  JSON.stringify(await planDrivers()) === '["Typed This Morning"]', JSON.stringify(await planDrivers()));

// A template holds cars by id, so one that has gone to the workshop since it
// was saved comes back with the app's usual warning rather than a refusal.
await page.click('[data-act="tab"][data-tab="cars"]');
await page.locator('#tab-cars tbody tr', { has: page.locator('[data-field="reg"][value="AA11111"]') }).locator('.chip', { hasText: 'Workshop' }).click();
await page.click('[data-act="tab"][data-tab="plan"]');
await page.click('#tab-plan .tpl [data-act="ask-template"]');
await page.click('#notices [data-act="load-template"]');
check('a template that brings back a car in the workshop warns, and still loads',
  (await page.locator('#tab-plan .problems').innerText()).includes('AA11111 is marked Workshop')
  && (await page.locator('#tab-plan tbody tr').count()) === 3,
  await page.locator('#tab-plan .problems').innerText());

// --- no offers: a template never raises itself (owner, 2026-10-01) ---
// Templates used to offer themselves on a weekday chosen under them. That is
// gone: the shelf's Load is the only way in. A plan saved with a day on a
// template keeps it, unused, so an older copy still reads what it wrote.
await loadPlan(withMonday);
check('a template is saved with no day', await page.evaluate(() => state.templates[0].weekday === ''));
check('and the shelf has no day box to set one', (await page.locator('#tab-plan .tpl select').count()) === 0);
const dayNow = await page.evaluate(() => planWeekday());
await loadPlan({ ...withMonday, templates: withMonday.templates.map((t) => ({ ...t, weekday: String(dayNow) })) });
check("a template saved set for the plan's day by an older copy raises nothing",
  (await page.locator('#notices .notice').count()) === 0, await page.locator('#notices').innerText());
check('and keeps that day in the plan, unused', await page.evaluate((d) => state.templates[0].weekday === String(d), dayNow));
await page.click('#tab-plan .tpl [data-act="ask-template"]');
check("the shelf's Load asks the question",
  (await page.locator('#notices .notice.warn').innerText()).includes("Replaces your 1 route with Monday's 3, with their drivers, cars, positions and rounds."),
  await page.locator('#notices .notice.warn').innerText());
check('and has loaded nothing while it waits to be answered',
  JSON.stringify(await planDrivers()) === '["Typed This Morning"]');
await page.click('#notices [data-act="load-template"]');
check('and only then is anything replaced, with a backup taken first',
  (await page.evaluate(() => state.routes.length)) === 3
  && (await page.evaluate(() => Store.backups()[0].label)) === 'Loading the Monday template',
  await page.evaluate(() => Store.backups()[0].label));

// A repair notice and the question, on screen together: exactly what loading
// a template that lost a car produces. Dismiss buttons carry the notice's
// index, so the wrong one going away would be quiet and wrong.
await loadPlan({
  ...withMonday,
  templates: [{
    id: 't1', name: 'Monday', weekday: '',
    routes: [{ name: '1', driver: 'Weekday One', carId: 'gone' }, ...mondayRoutes.slice(1)],
  }],
});
check('a repair notice stands alone', (await page.locator('#notices .notice').count()) === 1,
  await page.locator('#notices').innerText());
await page.click('#tab-plan .tpl [data-act="ask-template"]');
check('and the question joins it rather than piling up',
  (await page.locator('#notices .notice').count()) === 2 && (await page.locator('#notices .notice.warn').count()) === 1,
  await page.locator('#notices').innerText());
await page.click('#notices .notice.warn [data-act="dismiss"]');
check('dismissing the question takes the question, not the notice beside it',
  (await page.locator('#notices .notice').count()) === 1
  && (await page.locator('#notices .notice').innerText()).includes('Repaired saved data')
  && JSON.stringify(await planDrivers()) === '["Typed This Morning"]',
  await page.locator('#notices').innerText());

// --- the weekday templates: on every shelf once, empty until filled ---
// A plan from before them, with a template already named for Monday the way
// the week reads crews: only Tuesday to Friday are added, after it.
{
  const mandagText = JSON.stringify({ ...templatePlan, weekdayTemplates: undefined, templates: [{ id: 'tm', name: 'Mandag', weekday: '', routes: mondayRoutes }] });
  await page.evaluate((t) => localStorage.setItem('carcoord:v1', t), mandagText);
  await page.reload({ waitUntil: 'networkidle' });
  same('a plan with a Mandag template gains Tuesday to Friday only, after it',
    await page.evaluate(() => state.templates.map((t) => t.name)), ['Mandag', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
  check('with no repair notice, and nothing written until a change',
    (await page.locator('#notices .notice').count()) === 0 && (await page.evaluate(() => localStorage.getItem('carcoord:v1'))) === mandagText);
  const names = ['Monday', 'mon', 'Mondays', 'Monday crew', "Monday's crew", 'Mandag', ' tirsdag ', 'Weds', 'Onsdagsgjengen', 'THURSDAYS', 'Torsdag',
    'Fredagsvakta', 'fri.', 'LØRDAG', 'søndag', 'Tor', 'Weekend', 'Mon-Fri', 'Standard weekday'];
  same("store.js reads a template's day exactly as the week reads a crew's",
    await page.evaluate((ns) => ns.filter((n) => Store.weekdayOf(n) !== groupWeekday(n)), names), []);

  // An empty card: its name and what fills it, and nothing to load.
  const tue = page.locator('#tab-plan .tpl', { has: page.locator('[data-act="resave-template"][data-id="tpl-weekday-2"]') });
  check('an empty template reads "Not saved yet", above its Save', (await tue.locator('.tpl-empty').innerText()) === 'Not saved yet'
    && (await tue.locator('[data-act="resave-template"]').count()) === 1);
  check('and has no Load and no contents to show',
    (await tue.locator('[data-act="ask-template"]').count()) === 0 && (await tue.locator('[data-act="peek-template"]').count()) === 0);
  await page.evaluate(() => { askTemplate(state.templates[1]); render(); });
  check('asked to load anyway, it says it is not saved yet, and offers no Load',
    (await page.locator('#notices [data-act="load-template"]').count()) === 0
    && (await page.locator('#notices').innerText()).includes('The Tuesday template is not saved yet'));

  // Save fills it: two clicks, a backup, the name and day kept.
  const update = tue.locator('[data-act="resave-template"]');
  await update.click();
  check('one click on Save only arms it', (await update.innerText()) === 'Sure?'
    && (await page.evaluate(() => state.templates[1].routes.length)) === 0);
  await update.click();
  same('two clicks fill it with the plan\'s routes, keeping its id, name and day',
    await page.evaluate(() => { const t = state.templates[1]; return [t.id, t.name, t.weekday, t.routes.map((r) => r.driver).join()]; }),
    ['tpl-weekday-2', 'Tuesday', '', 'Weekday One,Weekday Two,']);
  check('after an "Updating the Tuesday template from the plan" backup', (await page.evaluate(() => Store.backups()[0].label)) === 'Updating the Tuesday template from the plan');
  check('and now it can be loaded', (await tue.locator('[data-act="ask-template"]').innerText()) === 'Load'
    && (await tue.locator('.tpl-name').innerText()) === 'Tuesday');

  // A weekday template deleted stays deleted.
  const wed = page.locator('#tab-plan .tpl', { has: page.locator('[data-act="resave-template"][data-id="tpl-weekday-3"]') }).locator('[data-act="del"]');
  await wed.click();
  await wed.click();
  await page.reload({ waitUntil: 'networkidle' });
  same('a deleted Wednesday template does not come back', await page.evaluate(() => state.templates.map((t) => t.name)), ['Mandag', 'Tuesday', 'Thursday', 'Friday']);
  // Nor after an older build saves the plan, dropping the mark (review,
  // 2026-10-01): a plan already carrying a default weekday template gains none.
  await page.evaluate(() => { const raw = JSON.parse(localStorage.getItem('carcoord:v1')); delete raw.weekdayTemplates; localStorage.setItem('carcoord:v1', JSON.stringify(raw)); });
  await page.reload({ waitUntil: 'networkidle' });
  same('nor after an older build saved the plan without the mark', await page.evaluate(() => state.templates.map((t) => t.name)), ['Mandag', 'Tuesday', 'Thursday', 'Friday']);
}

// --- loading a template in parts ---
// The plan has routes 1 and 9; Monday has 1, 2 and 3. Every combination does
// what its sentence says, and a tick writes nothing.
{
  const partsPlan = { ...templatePlan, routes: [
    { id: 'm1', name: '1', driver: 'Mine One', carId: 'c2', positionId: 'p2', round: '9' },
    { id: 'm9', name: '9', driver: 'Mine Nine', carId: 'c1', positionId: 'p1', round: '4' },
  ], templates: [{ id: 't1', name: 'Monday', weekday: '', routes: mondayRoutes }] };
  const question = page.locator('#notices .notice.warn');
  const says = () => question.locator('.tpl-says').innerText();
  const button = question.locator('[data-act="load-template"]');
  const tick = (part) => question.locator(`[data-act="tpl-part"][data-part="${part}"]`);
  const routesNow = () => page.evaluate(() => state.routes.map((r) => [r.name, r.driver, r.carId, r.positionId, r.round].join('|')));
  const ask = async (untick = []) => {
    await loadPlan(partsPlan);
    await page.click('#tab-plan .tpl [data-act="ask-template"]');
    for (const part of untick) await tick(part).click();
  };

  await ask();
  check('the load question has four ticks, all on', (await question.locator('[data-act="tpl-part"]:checked').count()) === 4
    && (await question.locator('.tpl-parts').innerText()).replace(/\s+/g, ' ').trim() === 'Routes Drivers Cars Positions and rounds');
  same('all on: it says it replaces the routes, with everything on them', await says(),
    "Replaces your 2 routes with Monday's 3, with their drivers, cars, positions and rounds. A backup is taken first, so Backups can undo it.");
  same('and the button says the same in short', await button.innerText(), 'Load Monday: routes, drivers, cars, positions');
  const stored = await page.evaluate(() => localStorage.getItem('carcoord:v1'));
  await tick('drivers').click();
  check('a tick changes the question, never the plan', (await page.evaluate(() => localStorage.getItem('carcoord:v1'))) === stored
    && JSON.stringify(await routesNow()) === JSON.stringify(['1|Mine One|c2|p2|9', '9|Mine Nine|c1|p1|4']));
  same('Routes on, Drivers off: the drivers come from the plan\'s route of the same name', await says(),
    "Replaces your 2 routes with Monday's 3, with their cars, positions and rounds. Their drivers come from your route of the same name, where there is one: 1 of 3 have one, and the other 2 start blank. A backup is taken first, so Backups can undo it.");
  same('its button', await button.innerText(), 'Load Monday: routes, cars, positions');
  await button.click();
  same('and it does that', await routesNow(), ['1|Mine One|c1|p1|1', '2||c2|p2|2', '3||||']);
  check('marks and gaps come with the routes', await page.evaluate(() => state.routes[0].highlight === true && state.routes[1].gapBefore === true));
  check('after a backup of the plan as it was', await page.evaluate(() => Store.backups()[0].label === 'Loading the Monday template'
    && JSON.parse(Store.backups()[0].json).routes.map((r) => r.driver).join() === 'Mine One,Mine Nine'));

  await ask(['routes']);
  same('Routes off: it keeps the routes and puts in the ticked parts by name', await says(),
    "Keeps your 2 routes and puts in Monday's drivers, cars, positions and rounds, by route name; 1 of your routes is not in Monday and keeps its. A backup is taken first, so Backups can undo it.");
  same('its button', await button.innerText(), "Put in Monday's drivers, cars and positions");
  await tick('cars').click();
  await tick('positions').click();
  same('Drivers only', await says(),
    "Keeps your 2 routes and puts in Monday's drivers, by route name; 1 of your routes is not in Monday and keeps its. A backup is taken first, so Backups can undo it.");
  same('its button', await button.innerText(), "Put in Monday's drivers");
  await button.click();
  same('and it does that: route 1 gets Monday\'s driver, route 9 keeps its own', await routesNow(), ['1|Weekday One|c2|p2|9', '9|Mine Nine|c1|p1|4']);
  same('the routes are the same routes', await page.evaluate(() => state.routes.map((r) => r.id)), ['m1', 'm9']);
  check('and it says what it did', (await page.locator('#notices .notice.info').last().innerText()).includes("Put in the Monday template's drivers on 1 route."));

  await ask(['routes', 'drivers', 'cars']);
  same('Positions and rounds only: its button', await button.innerText(), "Put in Monday's positions");
  await button.click();
  same('position and round go together', await routesNow(), ['1|Mine One|c2|p1|1', '9|Mine Nine|c1|p1|4']);

  await ask(['routes', 'drivers', 'cars', 'positions']);
  same('nothing ticked: it asks for a tick', await says(), 'Tick what to take from Monday.');
  check('and there is no button', (await button.count()) === 0);

  // Space on a tick from the keyboard: the focus stays on that tick.
  await tick('drivers').focus();
  await page.keyboard.press('Space');
  check('a tick pressed with Space keeps the focus on it', await page.evaluate(() => document.activeElement?.dataset.part === 'drivers' && document.activeElement.checked));
  await page.click('#notices .notice.warn [data-act="dismiss"]');
}

// --- templates are private to this PC, and travel in the JSON file ---
// The decisions table's call, asserted in both directions: a share code
// neither carries a template nor disturbs one, and the exported file does
// carry them, because `normalise()` now names the field.
await loadPlan(withMonday);
await page.click('[data-act="tab"][data-tab="data"]');
const ownCode = await copyCode(page, 'day');
await readCode(page, ownCode);
await page.click('[data-act="share-apply"]');
check('loading a shared list leaves the templates on this PC alone',
  await page.evaluate(() => state.templates.length === 1 && state.templates[0].name === 'Monday'));

const [tplFile] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="export"]')]);
const tplJson = JSON.parse(await readFile(await tplFile.path(), 'utf8'));
check('an exported copy carries the templates to the other manager',
  tplJson.templates.length === 1 && tplJson.templates[0].routes.length === 3);

await loadPlan(templatePlan);                          // a PC with no templates of its own
await page.click('[data-act="tab"][data-tab="data"]');
await page.setInputFiles('#importFile', { name: 'day.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(tplJson)) });
await page.click('[data-act="tab"][data-tab="plan"]');
check('and importing it brings them in', (await page.locator('#tab-plan .tpl').count()) === 1);

// ── the rail is where the day is assembled ────────────────────────────────
//
// It used to sit on the left and only report. On a wide screen the space to
// the right of the table was empty and adding a name meant leaving the plan,
// so it moved across, widened, and became editable. Everything here is also
// doable from the Drivers and Cars tabs; this is the short way round.

await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });
await page.setViewportSize({ width: 1680, height: 1000 });

const railNames = (panel) =>
  page.locator(`#tab-plan [data-panel="${panel}"] .rail-name`).evaluateAll((n) => n.map((x) => x.value));

await page.fill('#railDriver', 'Ana Novak, Bo Dahl, Cato Lie');
await page.click('[data-act="add-driver"][data-from]');
await page.fill('#railCar', 'SD12345 SE67890');
await page.click('[data-act="add-car"][data-from]');
same('the rail adds drivers without leaving the plan', await railNames('drivers'),
  ['Ana Novak', 'Bo Dahl', 'Cato Lie']);
same('and the fleet too', await railNames('cars'), ['SD12345', 'SE67890']);

check('the rail sits to the right of the table', await page.evaluate(() => {
  const rail = document.querySelector('#tab-plan .rail').getBoundingClientRect();
  const table = document.querySelector('#tab-plan .grid').getBoundingClientRect();
  return rail.left >= table.right - 1;
}));
// A row that is wider than the rail puts its buttons off the edge, where they
// cannot be pressed. The rail's inner grid column used to do exactly that.
same('and nothing in it is pushed off the edge', await page.evaluate(() => {
  const rail = document.querySelector('#tab-plan .rail').getBoundingClientRect();
  return Array.from(document.querySelectorAll('#tab-plan .rail-row'))
    .filter((r) => r.scrollWidth > r.clientWidth + 1 || r.getBoundingClientRect().right > rail.right + 1)
    .map((r) => r.querySelector('.rail-name').value);
}), []);

// Carrying a name onto the route it drives.
// A hand moves a few pixels before it travels, and that is where Chrome starts
// the drag. One jump straight across missed the start whenever the page above
// was laid out a little differently (a one-line notice instead of the tour's).
const carry = async (from, to) => {
  await from.hover(); await page.mouse.down();
  const b = await from.boundingBox();
  await page.mouse.move(b.x + b.width / 2 + 6, b.y + b.height / 2, { steps: 3 });
  await to.hover(); await to.hover(); await page.mouse.up();
};
const planRow = (n) => page.locator('#tab-plan tbody tr').nth(n);
await carry(page.locator('#tab-plan [data-panel="drivers"] li').first().locator('.grip'), planRow(2));
check('a driver dragged onto a route is written into it',
  (await planRow(2).locator('[data-field="driver"]').inputValue()) === 'Ana Novak',
  await planRow(2).locator('[data-field="driver"]').inputValue());
await carry(page.locator('#tab-plan [data-panel="cars"] li').first().locator('.grip'), planRow(0));
check('and a car dragged onto one is selected on it',
  (await planRow(0).locator('[data-field="carId"] option:checked').innerText()).includes('SD12345'),
  await planRow(0).locator('[data-field="carId"] option:checked').innerText());
check('the rail then says where that car went',
  (await page.locator('#tab-plan [data-panel="cars"] li').first().locator('.assign').innerText()).includes('Route 1'));

// Dragging inside the rail reorders the roster itself.
const orderWas = await railNames('drivers');
await carry(page.locator('#tab-plan [data-panel="drivers"] li').first().locator('.grip'),
            page.locator('#tab-plan [data-panel="drivers"] li').nth(2));
const orderNow = await railNames('drivers');
check('dragging a driver within the rail reorders the roster',
  JSON.stringify(orderNow) !== JSON.stringify(orderWas) && orderNow.length === 3
  && orderNow.slice().sort().join() === orderWas.slice().sort().join(),
  `${orderWas} -> ${orderNow}`);

// A tag, made and applied without opening the Labels tab.
await page.locator('#tab-plan [data-panel="cars"] li').first().locator('[data-act="tag"]').click();
check('the tag menu offers the tags that exist', (await page.locator('.tag-menu .tag-choice').count()) === 4);
await page.fill('#newTagName', 'No fuel card');
await page.click('[data-act="add-tag"]');
check('a tag made in the rail is applied to the row it was made on',
  (await page.locator('#tab-plan [data-panel="cars"] li').first().getAttribute('title')).includes('No fuel card'));
await page.click('[data-act="tab"][data-tab="labels"]');
check('and joins the car and position labels, not the driver tags',
  (await page.locator('#labelList tbody tr [data-field="name"]').evaluateAll((n) => n.map((x) => x.value))).includes('No fuel card')
  && !(await page.locator('#driverTagList tbody tr [data-field="name"]').evaluateAll((n) => n.map((x) => x.value))).includes('No fuel card'));
await page.click('[data-act="tab"][data-tab="plan"]');

// Drivers carry a tag of their own, from the driver tags: never a car label.
await page.locator('#tab-plan [data-panel="drivers"] li').first().locator('[data-act="tag"]').click();
same("a driver's tag menu offers the driver tags only",
  await page.locator('.tag-menu .tag-choice').allInnerTexts().then((t) => t.map((x) => x.trim())),
  ['No tag', 'Sick', 'Holiday', 'Vacation', 'Course', 'Special situation']);
await page.locator('.tag-menu .tag-choice', { hasText: 'Holiday' }).click();
check('a driver can be tagged too',
  (await page.locator('#tab-plan [data-panel="drivers"] li').first().getAttribute('title')).includes('Holiday'));
await page.locator('#tab-plan [data-panel="drivers"] li').nth(1).locator('[data-act="tag"]').click();
await page.fill('#newTagName', 'Nights');
await page.click('[data-act="add-tag"]');
check("a tag made in a driver's menu is a driver tag, and no label",
  await page.evaluate(() => state.driverTags.some((t) => t.name === 'Nights') && !state.labels.some((l) => l.name === 'Nights')
    && state.drivers[1].tagId === state.driverTags.find((t) => t.name === 'Nights').id));
await page.locator('#tab-plan [data-panel="cars"] li').first().locator('[data-act="tag"]').click();
check("and a car's tag menu offers the labels only",
  !(await page.locator('.tag-menu .tag-choice').allInnerTexts()).some((t) => /Holiday|Nights|Sick/.test(t))
  && (await page.locator('.tag-menu .tag-choice', { hasText: 'Workshop' }).count()) === 1);
await page.keyboard.press('Escape');

await page.reload({ waitUntil: 'networkidle' });
same('none of it disappears on a reload', await railNames('drivers'), orderNow);
check('including the tags', (await page.locator('#tab-plan [data-panel="drivers"] li').first().getAttribute('title')).includes('Holiday'));

// A template says what is in it, not only what it is called.
await page.fill('#newTemplate', 'Monday');
await page.click('[data-act="save-template"]');
check('a template\'s contents are not on show to begin with', (await page.locator('.tpl-body').count()) === 0);
// Laid out as the week under it is (owner, 2026-10-01): Monday to Friday in
// five columns on one row, in day order, and every other template after.
// Where each card sits in the shelf, measured from the shelf, so a scroll
// between two looks does not read as a card moving.
const tplCards = () => page.evaluate(() => {
  const shelf = document.querySelector('#planTemplates .shelf').getBoundingClientRect();
  return [...document.querySelectorAll('#planTemplates .tpl-head, #planTemplates .tpl-none')].map((c) => {
    const r = c.getBoundingClientRect();
    return { name: c.querySelector('.tpl-name').textContent.trim(), at: `${Math.round(r.left - shelf.left)},${Math.round(r.top - shelf.top)}` };
  });
});
const cardsBefore = await tplCards();
same('the shelf puts Monday to Friday first, in day order', cardsBefore.slice(0, 5).map((c) => c.name), ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
check('side by side on one row, as the week\'s columns are', new Set(cardsBefore.slice(0, 5).map((c) => c.at.split(',')[1])).size === 1
  && new Set(cardsBefore.slice(0, 5).map((c) => c.at.split(',')[0])).size === 5, JSON.stringify(cardsBefore));
// Resting the mouse on a card shows what it holds beside it, as a submenu
// opens beside its menu (owner, 2026-10-01); leaving lets it go.
const peek = page.locator('#tplPeek');
const filled = page.locator('#planTemplates .tpl-head[data-filled]').first();
await filled.hover();
await page.waitForTimeout(600);
check('resting the mouse on a card shows the routes it would put on the plan, beside it',
  await peek.isVisible() && (await peek.locator('.tpl-body tbody tr').count()) === 15 && await page.evaluate(() => {
    const l = document.getElementById('tplPeek').getBoundingClientRect(), c = document.querySelector('#planTemplates .tpl-head.shown').getBoundingClientRect();
    return l.left >= c.right || l.right <= c.left;
  }));
same('and moves no card', (await tplCards()).map((c) => c.at), cardsBefore.map((c) => c.at));
check('with the driver and car each route was saved with',
  (await peek.locator('.tpl-body tbody tr').nth(2).innerText()).includes('Ana Novak'),
  await peek.locator('.tpl-body tbody tr').nth(2).innerText());
await page.locator('#planWeek h3').hover();
await page.waitForTimeout(500);
check('moving away lets it go', await peek.isHidden() && (await page.locator('.tpl-body').count()) === 0);
// The route count pins it, for a click, a finger or the keyboard.
await page.locator('#planTemplates [data-act="peek-template"]').first().click();
await page.locator('#planWeek h3').hover();
await page.waitForTimeout(500);
check('a click on its route count keeps it open when the mouse leaves', await peek.isVisible()
  && (await page.locator('#planTemplates [data-act="peek-template"]').first().getAttribute('aria-expanded')) === 'true');
await page.keyboard.press('Escape');
check('and Esc shuts it', await peek.isHidden());
await page.locator('#planTemplates [data-act="peek-template"]').first().click();
await page.locator('#tplPeek [data-act="peek-template"]').click();
check('so does its ✕', await peek.isHidden());
await page.locator('#planTemplates [data-act="peek-template"]').first().click();
await page.mouse.click(5, 300);
check('and a click anywhere else', await peek.isHidden());
// From the keyboard the focus goes into it, and back to the count when it shuts.
await page.locator('#planTemplates [data-act="peek-template"]').first().focus();
await page.keyboard.press('Enter');
check('Enter on the route count pins it and puts the focus on its ✕', await peek.isVisible()
  && await page.evaluate(() => !!document.activeElement?.closest('#tplPeek')));
await page.keyboard.press('Enter');
check('and Enter there shuts it, handing the focus back to the count', await peek.isHidden()
  && await page.evaluate(() => document.activeElement?.dataset.act === 'peek-template' && !!document.activeElement.closest('#planTemplates')));

// --- the tag menu is never cut off ---
// It was drawn inside its row, and the rows sit in a list that scrolls, so the
// list cut it off after its first choice: the rest was there only by
// scrolling. On a roster of two, which is where it was reported.
const cutOff = (sel, pg = page) => pg.locator(sel).evaluate((box) => {
  const m = box.getBoundingClientRect();
  const out = [];
  if (m.top < 0 || m.left < 0 || m.bottom > innerHeight + 0.5 || m.right > document.documentElement.clientWidth + 0.5) out.push('the screen');
  for (let el = box.parentElement; el; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
    const b = el.getBoundingClientRect();
    if (m.top < b.top - 0.5 || m.bottom > b.bottom + 0.5 || m.left < b.left - 0.5 || m.right > b.right + 0.5) out.push(el.className || el.tagName);
  }
  return out;
});
// The drivers' menu lists the driver tags, so the tags go there, and in the
// labels too for the car.
const railFixture = (drivers, tags) => page.evaluate(([drivers, tags]) => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 6, date: nextWorkingDay(), qrOnSheet: false,
  labels: tags.map((name, i) => ({ id: `L${i}`, name, color: '#1565c0' })),
  driverTags: tags.map((name, i) => ({ id: `T${i}`, name, color: '#1565c0' })),
  cars: [{ id: 'c1', reg: 'AA11111', labelId: '', note: '' }], positions: [],
  routes: [{ id: 'r1', name: '1', driver: drivers[0], carId: '', positionId: '', round: '', highlight: false, gapBefore: false }],
  drivers: drivers.map((name, i) => ({ id: `d${i}`, name, available: true, tagId: '', note: '' })),
  driverGroups: [], templates: [],
})), [drivers, tags]);
const tagButton = (n) => page.locator('#tab-plan [data-panel="drivers"] li').nth(n).locator('[data-act="tag"]');

await page.setViewportSize({ width: 1600, height: 940 });
await railFixture(['jesper', 'je lo'], ['Course', 'New']);
await page.reload({ waitUntil: 'networkidle' });
await tagButton(0).click();
same('the tag menu opens whole, cut off by nothing', await cutOff('#tagMenu'), []);
check('every choice and the new-tag box are on show, not behind a scroll',
  await page.locator('#tagMenu').evaluate((m) => {
    const box = m.getBoundingClientRect();
    return [...m.querySelectorAll('.tag-choice, #newTagName, [data-act="add-tag"]')].every((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5;
    });
  }));
check('the keyboard is taken to it', await page.evaluate(() => document.activeElement?.classList.contains('tag-choice')));
await page.keyboard.press('ArrowDown');
check('and moves through it with the arrows', (await page.evaluate(() => document.activeElement?.textContent.trim())) === 'Course');
await page.keyboard.press('Escape');
check('Escape shuts it and hands the focus back to its button',
  await page.locator('#tagMenu').isHidden()
  && await page.evaluate(() => document.activeElement?.dataset.act === 'tag' && document.activeElement?.dataset.id === 'd0'));

// A long roster, scrolled down to its end: tagging a name near the bottom
// used to throw the list back to the top, and the row clicked out of sight.
await railFixture(Array.from({ length: 30 }, (_, i) => `Driver ${String(i + 1).padStart(2, '0')}`), ['Course']);
await page.reload({ waitUntil: 'networkidle' });
const driverList = page.locator('#tab-plan [data-panel="drivers"] .rail-list');
await driverList.evaluate((l) => { l.scrollTop = l.scrollHeight; });
const listWas = await driverList.evaluate((l) => l.scrollTop);
await tagButton(28).click();
const listNow = await page.locator('#tab-plan [data-panel="drivers"] .rail-list').evaluate((l) => l.scrollTop);
check('tagging near the bottom of a long roster leaves the list where it was', listWas > 0 && listNow === listWas, `${listWas} -> ${listNow}`);
same('and that menu is whole too', await cutOff('#tagMenu'), []);
check('beside the button it came from',
  await page.evaluate(() => {
    const b = document.querySelector('#tab-plan [data-act="tag"][data-id="d28"]').getBoundingClientRect();
    const m = document.querySelector('#tagMenu').getBoundingClientRect();
    return Math.abs(m.top - b.bottom) <= 4 || Math.abs(m.bottom - b.top) <= 4;
  }));
await page.click('#tab-plan thead');
check('a click anywhere else shuts it', await page.locator('#tagMenu').isHidden());

// Forty tags on a short screen: the choices scroll inside the menu, and the
// box for a new one stays in sight below them.
await page.setViewportSize({ width: 1280, height: 600 });
await railFixture(['jesper', 'je lo'], Array.from({ length: 40 }, (_, i) => `Tag ${i + 1}`));
await page.reload({ waitUntil: 'networkidle' });
await tagButton(0).click();
same('forty tags on a short screen still fit it', await cutOff('#tagMenu'), []);
check('with the choices scrolling inside and the new-tag box in sight',
  await page.locator('#tagMenu').evaluate((m) => {
    const c = m.querySelector('.tag-choices');
    const box = m.getBoundingClientRect(), input = m.querySelector('#newTagName').getBoundingClientRect();
    return c.scrollHeight > c.clientHeight && input.bottom <= box.bottom + 0.5 && input.top >= box.top;
  }));
await page.keyboard.press('Escape');

// The route picker lives by the same rule on a short screen.
await railFixture(Array.from({ length: 30 }, (_, i) => `Driver ${String(i + 1).padStart(2, '0')}`), []);
await page.reload({ waitUntil: 'networkidle' });
await page.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').click();
same('the driver grid fits a short screen rather than running off it', await cutOff('#picker'), []);
await page.keyboard.press('Escape');

// --- the week under the route list, and the Drivers panel's chip line ---
// A group named for a weekday is that day's column under the route list,
// however it was written; every other group — Saturday's and Sunday's, a day
// named twice, a group that is no day — is a chip in the Drivers panel, after
// All. (The row of Mon–Sun buttons beside the plan went in 0.7.0. Its checks
// were re-proved against the columns and the chip line: here, and in the
// layout cases near the end. The two that were retired say why where they
// stood.)
same('a group is matched to its day the way people write them',
  await page.evaluate(() => ['Monday', 'mon', 'Mondays', 'Monday crew', 'Mandag', ' tirsdag ', 'Weds', 'LØRDAG', 'søndag', 'Tor', 'Weekend', 'Mon-Fri']
    .map((n) => groupWeekday(n))),
  [1, 1, 1, 1, 1, 2, 3, 6, 0, -1, -1, -1]);
await page.setViewportSize({ width: 1600, height: 940 });
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 4, date: nextWorkingDay(), qrOnSheet: false, labels: [], cars: [], positions: [], routes: [],
  drivers: ['Ana', 'Bo', 'Cai', 'Dee', 'Efe'].map((name, i) => ({ id: `d${i}`, name, available: true, labelId: '', note: '' })),
  driverGroups: [
    { id: 'g1', name: 'Monday', driverIds: ['d0', 'd1'] },
    { id: 'g2', name: 'Tuesdays', driverIds: ['d2'] },
    { id: 'g3', name: 'Weekend crew', driverIds: ['d3'] },
    { id: 'g4', name: 'Mon', driverIds: ['d4'] },
  ],
  templates: [],
})));
await page.reload({ waitUntil: 'networkidle' });
const chips = () => page.locator('#tab-plan .rail-groups .btn').evaluateAll((bs) => bs.map((b) =>
  b.textContent.trim() + (b.classList.contains('on') ? '*' : '') + (b.classList.contains('quiet') ? '-' : '')));
const cols = () => page.locator('#planWeek .week-col').evaluateAll((cs) => cs.map((c) =>
  c.querySelector('.week-day').textContent.slice(0, 3) + (c.querySelector('.week-load.lit') ? '*' : '') + (c.classList.contains('quiet') ? '-' : '')));
const loadDay = (day) => page.click(`#planWeek .week-col[data-day="${day}"] [data-act="apply-group"]`);
same('the week: Monday to Friday, the days with no crew quiet', await cols(), ['Mon', 'Tue', 'Wed-', 'Thu-', 'Fri-']);
same('the chip line: All, then every group with no column', await chips(), ['All*', 'Weekend crew', 'Mon']);
check("the plan's day is marked in the week", await page.evaluate(() => {
  const c = document.querySelector('#planWeek .week-col[aria-current="date"]');
  const d = planWeekday();
  return d >= 1 && d <= 5 ? Number(c?.dataset.day) === d : !c;
}));

await loadDay(1);
same("Monday's Load makes exactly the Monday crew the ones in", await inToday(), ['Ana', 'Bo']);
same('and lights Monday, with All no longer lit', [...await cols(), ...await chips()], ['Mon*', 'Tue', 'Wed-', 'Thu-', 'Fri-', 'All', 'Weekend crew', 'Mon']);
await loadDay(2);
same("Tuesday's then replaces them rather than adding to them", await inToday(), ['Cai']);
await page.click('#tab-plan .rail-groups [data-act="all-in"]');
same('All puts everyone in', await inToday(), ['Ana', 'Bo', 'Cai', 'Dee', 'Efe']);

await loadDay(1);
await page.click('#planWeek .week-col[data-day="3"] [data-act="save-day-crew"]');
check("Wednesday's column saves who is in as Wednesday's crew",
  await page.evaluate(() => state.driverGroups.some((g) => g.name === 'Wednesday' && g.driverIds.join() === 'd0,d1')));
same('which is its column from then on, lit because it is in force', await cols(), ['Mon*', 'Tue', 'Wed*', 'Thu-', 'Fri-']);

await page.click('[data-act="tab"][data-tab="drivers"]');
check('the Drivers tab says where each group is on the day plan',
  (await page.locator('#tab-drivers .group', { has: page.locator('[data-field="name"][value="Monday"]') }).locator('.day-badge').innerText()) === 'Mon column'
  && (await page.locator('#tab-drivers .group', { has: page.locator('[data-field="name"][value="Monday"]') }).locator('.day-badge').getAttribute('title')) === 'This group is the Monday column under the route list'
  && (await page.locator('#tab-drivers .group', { has: page.locator('[data-field="name"][value="Mon"]') }).locator('.day-badge').innerText()) === 'Monday twice');
same('and offers the weekdays that have no crew yet', await page.locator('#tab-drivers .day-add .btn').allInnerTexts(), ['Thu', 'Fri']);
check("its hint names the column under the route list", (await page.locator('#tab-drivers .hint', { hasText: 'column under the route list' }).count()) === 1);
await page.evaluate(() => { state.driverGroups.push({ id: 'gs', name: 'Lørdag', driverIds: ['d0'] }); render(); });
check('a Saturday crew is badged as its own button in the Drivers panel',
  (await page.locator('#tab-drivers .group', { has: page.locator('[data-field="name"][value="Lørdag"]') }).locator('.day-badge').innerText()) === 'Sat · own button');
await page.evaluate(() => { state.driverGroups = state.driverGroups.filter((g) => g.id !== 'gs'); render(); });
await page.locator('#tab-drivers .day-add .btn', { hasText: 'Fri' }).click();
check('one click makes that day its group', await page.evaluate(() => state.driverGroups.some((g) => g.name === 'Friday' && g.driverIds.length === 0)));
await page.click('[data-act="tab"][data-tab="plan"]');

// --- what an independent check of the tag menu and the week found ---
same('more of the ways a day gets written are read as that day',
  await page.evaluate(() => ['Mondays.', "Monday's crew", 'Monday team', 'Monday-crew', 'Mandager', 'Søndager'].map((n) => groupWeekday(n))),
  [1, 1, 1, 1, 1, 0]);
const weekFixture = (extra = {}) => page.evaluate((extra) => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 4, date: nextWorkingDay(), qrOnSheet: false, labels: [], cars: [], positions: [],
  routes: Array.from({ length: 40 }, (_, i) => ({ id: `r${i}`, name: String(i + 1), driver: '', carId: '', positionId: '', round: '', highlight: false, gapBefore: false })),
  drivers: Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, name: `Driver ${String(i + 1).padStart(2, '0')}`, available: true, labelId: '', note: '' })),
  driverGroups: [{ id: 'g1', name: 'Monday', driverIds: ['d0', 'd1', 'd2'] }],
  templates: [], ...extra,
})), extra);
const railList = (panel) => page.locator(`#tab-plan [data-panel="${panel}"] .rail-list`);

await page.setViewportSize({ width: 1600, height: 940 });
await weekFixture({ driverGroups: [{ id: 'g1', name: 'Monday', driverIds: ['d0', 'd1'] }, { id: 'g2', name: 'Thursday', driverIds: [] }] });
await page.reload({ waitUntil: 'networkidle' });
same('an empty crew is as quiet as a missing one, with no Load', await cols(), ['Mon', 'Tue-', 'Wed-', 'Thu-', 'Fri-']);
check('it offers to save who is in, and sends nobody away',
  (await page.evaluate(() => state.drivers.every((d) => d.available))) && (await page.locator('#planWeek .week-col[data-day="4"] [data-act="save-day-crew"]').count()) === 1);
await page.evaluate(() => { state.drivers[5].available = false; render(); });
await page.click('#planWeek .week-col[data-day="4"] [data-act="save-day-crew"]');
check('the Save counts who is in when it is pressed, and fills the empty crew rather than making a second',
  await page.evaluate(() => state.driverGroups.filter((g) => groupWeekday(g.name) === 4).length === 1
    && state.driverGroups.find((g) => g.id === 'g2').driverIds.length === 29));

// Retired: "a question about a day leaves every other question up". There is
// no day question any more: a weekday's column saves in place, and a Saturday
// or Sunday crew is now made on the Drivers tab (Add a crew for Sat, then
// tick names).
await page.evaluate(() => { notices = []; render(); window.scrollTo(0, 0); });

// The week sits under 40 routes, below the fold: brought into view first, as
// the leader would scroll to it, so the click itself scrolls nothing.
await page.locator('#planWeek .week-col[data-day="1"] [data-act="apply-group"]').scrollIntoViewIfNeeded();
const weekTopWas = await page.locator('#planWeek').evaluate((b) => b.getBoundingClientRect().top);
await loadDay(1);
check('a Load adds no notice, so the week stays under the pointer',
  (await page.locator('#notices .notice').count()) === 0
  && Math.abs((await page.locator('#planWeek').evaluate((b) => b.getBoundingClientRect().top)) - weekTopWas) < 1);
await page.click('#tab-plan .rail-groups [data-act="all-in"]');

await railList('drivers').evaluate((l) => { l.scrollTop = 400; });
await page.waitForTimeout(50);
await page.click('[data-act="tab"][data-tab="drivers"]');
await page.click('[data-act="tab"][data-tab="plan"]');
check('a trip to another tab leaves the rail lists where they were', (await railList('drivers').evaluate((l) => l.scrollTop)) === 400,
  String(await railList('drivers').evaluate((l) => l.scrollTop)));
await loadDay(1);
check('but a Load shows the crew it brought in, at the top', (await railList('drivers').evaluate((l) => l.scrollTop)) === 0);

await page.focus('#planWeek .week-col[data-day="2"] [data-act="save-day-crew"]');
await page.keyboard.press('Enter');
check("an empty day's Save pressed from the keyboard takes the focus to its new Load",
  await page.evaluate(() => document.activeElement?.matches('#planWeek .week-col[data-day="2"] [data-act="apply-group"]')));
await page.focus('#planWeek .week-col[data-day="1"] [data-act="apply-group"]');
await page.keyboard.press('Enter');
check('and a Load pressed from the keyboard keeps the focus on itself',
  await page.evaluate(() => document.activeElement?.matches('#planWeek .week-col[data-day="1"] [data-act="apply-group"]')));
await page.evaluate(() => { notices = []; render(); });

// Retired: "the question a day raises is in view, clear of the top bar". A
// column's Save sits where it was pressed and asks nothing anywhere else.
await page.evaluate(() => { window.scrollTo(0, 0); });

// A click into a box while a tag menu is open lands in the box. The click
// is at the box's middle, so the caret can land inside the name rather than
// after it, depending on how wide the rail draws: the X only has to arrive.
await page.locator('#tab-plan [data-panel="drivers"] li').first().locator('[data-act="tag"]').click();
await page.locator('#tab-plan [data-panel="drivers"] li').nth(1).locator('.rail-name').click();
await page.keyboard.type('X');
check('a click into a text box with a tag menu open is not lost',
  await page.locator('#tagMenu').isHidden() && (await page.locator('#tab-plan [data-panel="drivers"] li').nth(1).locator('.rail-name').inputValue()).includes('X'));

// Templates: each keeps its own place in its list.
await weekFixture({ templates: ['Monday', 'Friday'].map((name, t) => ({ id: `t${t}`, name, weekday: '',
  routes: Array.from({ length: 30 }, (_, i) => ({ name: String(i + 1), driver: `${name} ${i}`, carId: '', positionId: '', round: '', highlight: false, gapBefore: false })) })) });
await page.reload({ waitUntil: 'networkidle' });
await page.locator('#planTemplates [data-act="peek-template"]').first().click();
await page.locator('#tplPeek .tpl-body').evaluate((b) => { b.scrollTop = 300; });
await page.waitForTimeout(50);
await page.locator('#planTemplates [data-act="peek-template"]').nth(1).click();
check('a second template opens at its own top, not where the first was left', (await page.locator('#tplPeek .tpl-body').evaluate((b) => b.scrollTop)) === 0);
await page.keyboard.press('Escape');

// A group renamed into a day is badged as it is typed.
await page.click('[data-act="tab"][data-tab="drivers"]');
await page.locator('#tab-drivers .group [data-field="name"]').first().fill('Thursday');
check('renaming a group into a day changes its badge there and then',
  (await page.locator('#tab-drivers .group').first().locator('.day-badge').innerText()) === 'Thu column');
await page.click('[data-act="tab"][data-tab="plan"]');

// On a stacked screen, a tag menu whose row scrolls up under the top bar goes with it.
await page.setViewportSize({ width: 1100, height: 800 });
await page.evaluate(() => window.scrollTo(0, 0));
await page.locator('#tab-plan [data-panel="drivers"] li').nth(2).locator('[data-act="tag"]').click();
// Far enough that the row is under the bar, wherever the day strip put it.
await page.locator('#tab-plan [data-panel="drivers"] li').nth(2).evaluate((li) => window.scrollTo(0, li.getBoundingClientRect().top + window.scrollY - 20));
await page.waitForTimeout(100);
check('a tag menu whose row scrolls up under the top bar shuts', await page.locator('#tagMenu').isHidden());

// A phone: the group question can be read. (Every weekday on screen is now
// the week box's own check at 390, in the layout cases.)
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => window.scrollTo(0, 0));
await page.evaluate(() => { state.driverGroups.push({ id: 'gq', name: 'Reserves', driverIds: [] }); render(); });
await page.click('#tab-plan .rail-groups [data-act="group-empty"]');
check("an empty group's question reads as a sentence, not a word per line",
  (await page.locator('#tab-plan .day-ask span').first().evaluate((s) => s.getBoundingClientRect().width)) > 200);
await page.evaluate(() => { dayAsk = null; state.driverGroups = state.driverGroups.filter((g) => g.id !== 'gq'); notices = []; render(); });

// --- what a second check of those fixes found ---
same('Norwegian writes the crew into the day, and has its own short forms',
  await page.evaluate(() => ['Mandagsgjeng', 'Fredagsvakta', 'Tirsdagslaget', 'Man', 'Ons', 'Lør', 'Tor'].map((n) => groupWeekday(n))),
  [1, 5, 2, 1, 3, 6, -1]);
await page.setViewportSize({ width: 1600, height: 940 });
await weekFixture({ labels: [{ id: 'L1', name: 'Course', color: '#1565c0' }],
  cars: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, reg: `EL${10000 + i}`, labelId: '', note: '' })),
  driverGroups: [{ id: 'g1', name: 'Weekend', driverIds: [] }] });
await page.reload({ waitUntil: 'networkidle' });

await page.locator('#tab-plan [data-panel="drivers"] li').nth(3).locator('[data-act="tag"]').click();
await page.click('#newTagName');
await page.keyboard.type('Nights');
await page.keyboard.press('Enter');
check('Enter in the new-tag box adds the tag and the menu stays shut, with the focus back on its button',
  await page.locator('#tagMenu').isHidden()
  && await page.evaluate(() => document.activeElement?.dataset.act === 'tag' && state.drivers[3].tagId === state.driverTags.find((t) => t.name === 'Nights')?.id));

await page.locator('#tab-plan .rail-groups .btn', { hasText: 'Weekend' }).click();
check('an empty group in the chip line sends nobody away, and says why',
  await page.evaluate(() => state.drivers.every((d) => d.available))
  && (await page.locator('#tab-plan .day-ask').innerText()).includes('Weekend has nobody in it yet'));

// (The tag just made raised a notice of its own; clear it, so what follows
// counts only what setting up the week adds.)
await page.evaluate(() => { notices = []; render(); });
await page.click('#planWeek .week-col[data-day="2"] [data-act="save-day-crew"]');
await page.evaluate(() => { state.drivers.slice(10).forEach((d) => { d.available = false; }); render(); });
check("an empty day's Save counts who is in as it stands",
  (await page.locator('#planWeek .week-col[data-day="3"] [data-act="save-day-crew"]').innerText()).includes('Save the 10 in'));
await page.click('#planWeek .week-col[data-day="3"] [data-act="save-day-crew"]');
check('setting up the week from its columns piles nothing up above the plan',
  (await page.locator('#notices .notice').count()) === 0 && (await page.locator('#planWeek .week-col[data-day="3"] .week-load.lit').count()) === 1);
await page.click('#tab-plan .day-ask [data-act="day-ask-close"]');

// A list emptied and filled again starts at its top, not at a place the old
// list had been scrolled to.
await railList('cars').evaluate((l) => { l.scrollTop = l.scrollHeight; });
await page.waitForTimeout(50);
await page.evaluate(() => { state.cars = []; render(); state.cars = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, reg: `ZZ${100 + i}`, labelId: '', note: '' })); render(); });
check('a list emptied and filled again opens at its top', (await railList('cars').evaluate((l) => l.scrollTop)) === 0);

// Notices keep their offer and their ✕ together at any width.
await page.setViewportSize({ width: 560, height: 900 });
await page.evaluate(() => { note('warn', 'A question with a long sentence that has to wrap onto more than one line at this width, the way the spot-names question does', { act: 'split-rounds', kind: '', id: '', text: 'Split the rounds out' }); render(); });
check("a notice's offer and its ✕ stay side by side",
  await page.locator('#notices .notice').last().evaluate((n) => {
    const o = n.querySelector('[data-act="split-rounds"]').getBoundingClientRect(), x = n.querySelector('[data-act="dismiss"]').getBoundingClientRect();
    return Math.abs(o.top - x.top) < 2 && x.left > o.right;
  }));
await page.evaluate(() => { notices = []; render(); });

// Phone.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => window.scrollTo(0, 0));
// On a phone, across two Loads, the chip line keeps its height and each chip
// its width, so nothing under the next tap moves.
const chipLine = () => page.locator('#tab-plan .rail-groups').evaluate((p) =>
  [Math.round(p.getBoundingClientRect().height), ...[...p.children].map((b) => Math.round(b.getBoundingClientRect().width))].join());
const chipsWas = await chipLine();
await loadDay(2);
await loadDay(3);
check('on a phone, across two Loads, the chip line keeps its height and every chip its width', (await chipLine()) === chipsWas, `${chipsWas} -> ${await chipLine()}`);

const tableBox = page.locator('#tab-plan .plan-table');
await tableBox.evaluate((b) => { b.scrollLeft = 300; });
await page.waitForTimeout(50);
await page.evaluate(() => { state.routes[0].highlight = !state.routes[0].highlight; render(); });
check('on a phone the route table keeps its sideways place across a redraw', (await tableBox.evaluate((b) => b.scrollLeft)) === 300,
  String(await tableBox.evaluate((b) => b.scrollLeft)));

const tagAt = await page.locator('#tab-plan [data-panel="drivers"] li').first().locator('[data-act="tag"]').evaluate((b) => b.getBoundingClientRect().top + scrollY);
await page.evaluate((y) => window.scrollTo(0, y - 60), tagAt);
await page.locator('#tab-plan [data-panel="drivers"] li').first().locator('[data-act="tag"]').evaluate((b) => b.focus({ preventScroll: true }));
await page.keyboard.press('Enter');
check('a tag button reached under the top bar still opens its menu, in sight', await page.locator('#tagMenu').isVisible() && (await cutOff('#tagMenu')).length === 0);
await page.click('#newTagName');
await page.keyboard.type('Half');
await page.setViewportSize({ width: 390, height: 520 });
await page.waitForTimeout(100);
check("a phone's keyboard shortening the screen keeps the menu, what was typed, and the box on screen",
  await page.locator('#tagMenu').isVisible() && (await page.locator('#newTagName').inputValue()) === 'Half'
  && await page.locator('#newTagName').evaluate((i) => { const r = i.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
await page.keyboard.press('Escape');
await page.setViewportSize({ width: 1600, height: 940 });

// The second press of a delete can be made from the keyboard.
const carsBefore = await page.evaluate(() => state.cars.length);
await page.locator('#tab-plan [data-panel="cars"] li').first().locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
await page.keyboard.press('Enter');
check('a delete confirmed from the keyboard deletes', (await page.evaluate(() => state.cars.length)) === carsBefore - 1);

// --- and what a third check found ---
await weekFixture({ driverGroups: [{ id: 'g1', name: 'Weekend', driverIds: [] }] });
await page.reload({ waitUntil: 'networkidle' });
// "A question overtaken on the Drivers tab turns into the answer" is now a
// column: a crew added meanwhile shows with Load and no Save (layout cases).
await page.locator('#tab-plan .rail-groups .btn', { hasText: 'Weekend' }).click();
await page.evaluate(() => { state.driverGroups.find((g) => g.id === 'g1').driverIds.push('d5'); render(); });
check('and a line about an empty crew goes once names are ticked into it', (await page.locator('#tab-plan .day-ask').count()) === 0);

await page.evaluate(() => window.scrollTo(0, 800));
await page.evaluate(() => document.querySelector('.tabs button').focus());
check('focus in the top bar does not move the page', (await page.evaluate(() => scrollY)) === 800);
await page.evaluate(() => window.scrollTo(0, 0));

await page.click('[data-act="tab"][data-tab="drivers"]');
const rosterWas = await page.evaluate(() => state.drivers.length);
await page.fill('#newDriver', 'Enter Kari');
await page.press('#newDriver', 'Enter');
check('Enter in the Drivers tab box adds to the roster', (await page.evaluate(() => state.drivers.length)) === rosterWas + 1);
await page.locator('#tab-drivers tbody tr').first().locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
await page.keyboard.press('Enter');
check('a delete confirmed from the keyboard works on the Drivers tab too', (await page.evaluate(() => state.drivers.length)) === rosterWas);
await page.locator('#tab-drivers tbody tr').first().locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
await page.focus('#newDriver');
await page.keyboard.type('A');
await page.waitForTimeout(3300);
await page.keyboard.type('B');
check('the disarm three seconds later leaves the focus, and the typing, where they were', (await page.inputValue('#newDriver')) === 'AB');
await page.click('[data-act="tab"][data-tab="plan"]');

// --- and a fourth ---
await page.setViewportSize({ width: 1600, height: 940 });
await weekFixture();
await page.reload({ waitUntil: 'networkidle' });
const planRowN = (n) => page.locator('#tab-plan tbody tr').nth(n);

await planRowN(0).locator('[data-act="del"]').click();
check('a delete armed with the mouse does not keep the focus on it', await page.evaluate(() => !document.activeElement?.classList.contains('armed')));
await page.evaluate(() => { armed = null; render(); });

await planRowN(0).locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
await planRowN(1).locator('[data-act="toggle"][data-field="gapBefore"]').focus();
await page.waitForTimeout(3300);
check('the disarm puts the focus back on the very button it was on, not its neighbour',
  await page.evaluate(() => document.activeElement?.dataset.field === 'gapBefore' && document.activeElement?.closest('tr')?.dataset.route === 'r1'));

await planRowN(0).locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
await planRowN(1).locator('[data-field="name"]').evaluate((i) => { i.focus(); i.select(); });
await page.waitForTimeout(3300);
await page.keyboard.type('7');
check('and keeps the whole selection, so typing replaces rather than adds', (await page.evaluate(() => state.routes[1].name)) === '7',
  await page.evaluate(() => state.routes[1].name));

const dayWas = await page.evaluate(() => state.routes[1].name);
await page.locator('[data-act="clear-day"]').focus();
await page.keyboard.down('Enter');
await page.keyboard.down('Enter');
await page.keyboard.up('Enter');
check('holding Enter on Clear does not confirm it by repeat', (await page.evaluate(() => state.routes[1].name)) === dayWas);
await page.evaluate(() => { armed = null; render(); });

await page.setViewportSize({ width: 390, height: 844 });
const boxAt = await planRowN(20).locator('[data-act="del"]').evaluate((b) => b.getBoundingClientRect().top + scrollY);
await page.evaluate((y) => window.scrollTo(0, y - 60), boxAt);
await planRowN(21).locator('[data-field="name"]').evaluate((i) => i.focus({ preventScroll: true }));
await page.keyboard.press('Shift+Tab');
await page.waitForTimeout(100);
check('Shift+Tab onto something under the top bar scrolls it clear of the bar',
  await planRowN(20).locator('[data-act="del"]').evaluate((b) => document.activeElement === b
    && b.getBoundingClientRect().top >= document.querySelector('.topbar').getBoundingClientRect().bottom));

// But not for the mouse, and not for the app putting the focus back: a press
// on a button half under the bar lands, and a disarm leaves the page where the
// user scrolled it.
await page.setViewportSize({ width: 1600, height: 940 });
const markAt = await planRowN(12).locator('[data-act="toggle"][data-field="highlight"]').evaluate((b) => b.getBoundingClientRect().top + scrollY);
await page.evaluate((y) => window.scrollTo(0, y - 55), markAt);
const markBox = await planRowN(12).locator('[data-act="toggle"][data-field="highlight"]').evaluate((b) => { const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.bottom - 4]; });
await page.mouse.move(markBox[0], markBox[1]);
await page.mouse.down();
await page.waitForTimeout(100);
await page.mouse.up();
check('a mouse press on a button half under the top bar lands', await page.evaluate(() => state.routes[12].highlight === true));
await page.evaluate(() => window.scrollTo(0, 0));
await planRowN(3).locator('[data-act="del"]').focus();
await page.keyboard.press('Enter');
// The press's own focus check runs a frame later (clearing the top bar);
// a scroll made inside that frame raced it. A person scrolls later than that.
await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
await page.evaluate(() => window.scrollTo(0, 900));
await page.waitForTimeout(3300);
check('a disarm leaves the page where the user scrolled it', (await page.evaluate(() => scrollY)) === 900, String(await page.evaluate(() => scrollY)));
// Even with the focus in the Date box, which Chromium scrolls to whatever it is told.
await page.evaluate(() => window.scrollTo(0, 0));
await page.locator('[data-act="clear-day"]').click();
await page.click('#date');
await page.evaluate(() => window.scrollTo(0, 900));
await page.waitForTimeout(3300);
check('a disarm leaves the page where it is with the focus in the Date box too', (await page.evaluate(() => scrollY)) === 900, String(await page.evaluate(() => scrollY)));
// Escape from the route picker hands the focus back to a box scrolled under
// the top bar meanwhile: it comes out from under the bar.
await page.evaluate(() => window.scrollTo(0, 0));
const drvAt = await planRowN(12).locator('[data-field="driver"]').evaluate((i) => i.getBoundingClientRect().top + scrollY);
await page.evaluate((y) => window.scrollTo(0, y - 150), drvAt);
await planRowN(12).locator('[data-field="driver"]').click();
await page.keyboard.press('ArrowDown');
await page.evaluate((y) => window.scrollTo(0, y - 30), drvAt);
await page.keyboard.press('Escape');
await page.waitForTimeout(100);
check('Escape from the picker brings its box out from under the top bar',
  await planRowN(12).locator('[data-field="driver"]').evaluate((i) => document.activeElement === i
    && i.getBoundingClientRect().top >= document.querySelector('.topbar').getBoundingClientRect().bottom));
await page.evaluate(() => window.scrollTo(0, 0));
await page.setViewportSize({ width: 390, height: 844 });

await page.evaluate(() => window.scrollTo(0, 0));
await page.locator('#tab-plan [data-panel="drivers"] li').nth(7).locator('[data-act="tag"]').click();
await page.click('#newTagName');
await page.keyboard.type('Flat');
await page.setViewportSize({ width: 390, height: 450 });
await page.waitForTimeout(150);
check('a window shortened under a menu opened low in the list keeps it, its words, and its box in view',
  await page.locator('#tagMenu').isVisible() && (await page.locator('#newTagName').inputValue()) === 'Flat'
  && await page.locator('#newTagName').evaluate((i) => { const r = i.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
await page.keyboard.press('Escape');
await page.setViewportSize({ width: 1600, height: 940 });

await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- app notices must not print on the sheet ---
await page.evaluate(() => {
  document.querySelector('#notices').innerHTML = '<div class="notice info">Loaded 15 routes for 2026-09-18.</div>';
});
await page.emulateMedia({ media: 'print' });
const printed = await page.evaluate(() => {
  const n = document.querySelector('#notices');
  const rail = document.querySelector('#tab-plan .rail');
  return {
    display: getComputedStyle(n).display,
    // Boxes, not computed display: the rail's own display stays `grid` while
    // the main it sits in is hidden, so only "does it lay out" answers this.
    railBoxes: rail ? rail.getClientRects().length : 0,
    sheetTop: document.querySelector('#sheet').getBoundingClientRect().top,
  };
});
await page.emulateMedia({ media: null });
check('notices are hidden when printing', printed.display === 'none', `display=${printed.display}`);
// The rail is inside main, which the print rules already hide. Nothing about
// the sheet's own stylesheet changed, and this is the check that says so.
check('the rail does not reach the paper', printed.railBoxes === 0, `${printed.railBoxes} boxes`);
check('the sheet still starts at the top of the page', printed.sheetTop <= 1, `top=${printed.sheetTop}`);

await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- a question raised from the shelf has to be somewhere you can see it ---
// The shelf sits at the foot of a full day plan while notices render at its
// head. Every other assertion about the question passes whether or not it is
// on screen, so this is the only one that catches the click that looks dead.
await page.fill('#newTemplate', 'Monday');
await page.click('[data-act="save-template"]');
await page.locator('#newTemplate').scrollIntoViewIfNeeded();
const shelfWasBelow = await page.evaluate(() =>
  document.querySelector('#newTemplate').getBoundingClientRect().top > window.innerHeight / 2);
check('the shelf is far enough down the plan for this to be a real test', shelfWasBelow);
await page.locator('[data-act="ask-template"]').first().click();
check('asking from the shelf scrolls the question into view', await page.evaluate(() => {
  const q = document.querySelector('#notices .notice.warn');
  if (!q) return false;
  const r = q.getBoundingClientRect();
  return r.top >= 0 && r.bottom <= window.innerHeight;
}));

await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- the server turns a bad URL into a 404, not a dead process ---
const malformed = await fetch(base + '%').then((r) => r.status, () => 'connection died');
check('a malformed URL is a 404, not a crash', malformed === 404, String(malformed));
check('the server is still alive after it', (await fetch(base).then((r) => r.status, () => 0)) === 200);

// --- the page a phone opens must not scroll sideways ---
// Share links open this page on a phone, so phone width is a real use, not a
// courtesy.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 1, date: nextWorkingDay(), labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a', onSheet: true }],
  cars: [{ id: 'c1', reg: 'AA11111' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [{ id: 'r1', name: '1', driver: 'Ana Ruiz', carId: 'c1', positionId: 'p1' }],
  // Two drivers, one tagged and one with a note, and a group: the widest the
  // Drivers tab's row gets.
  drivers: [{ id: 'd1', name: 'Ana Ruiz', available: true, labelId: 'L1', note: '' }, { id: 'd2', name: 'Bo Lind', available: true, labelId: '', note: 'Back Monday' }],
  driverGroups: [{ id: 'g1', name: 'Monday', driverIds: ['d1'] }],
  // A saved template too: the shelf card is the widest row the day plan can
  // grow — name button, route count, weekday select and delete, side by side.
  templates: [{ id: 't1', name: 'Monday', weekday: '1',
    routes: [{ name: '1', driver: 'Ana Ruiz', carId: 'c1', positionId: 'p1', round: '1' }] }],
})));
await page.reload({ waitUntil: 'networkidle' });
for (const name of ['plan', 'drivers', 'cars', 'positions', 'labels', 'data']) {
  await page.click(`[data-act="tab"][data-tab="${name}"]`);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check(`the ${name} tab fits a phone screen`, !wide);
}
await page.click('[data-act="tab"][data-tab="drivers"]');
check("on a phone, a driver's five usual days sit on one line, and the note box has room", await page.evaluate(() => {
  const tops = new Set([...document.querySelectorAll('#tab-drivers tbody tr:first-child .day-tick')].map((b) => Math.round(b.getBoundingClientRect().top)));
  return tops.size === 1 && document.querySelector('#tab-drivers tbody tr:first-child [data-field="note"]').getBoundingClientRect().width > 0;
}));
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'networkidle' });

// --- a share code is written by people, so nothing in it is taken on trust ---
// These are payloads no honest build produces: a row truncated to nothing by a
// chat client, a colour typed by someone curious, a date that is a sentence.
// All three used to reach code that assumed otherwise.
const rawCode = (payload) => 'CC1U.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
const pcHostile = await browser.newContext();
const h = await pcHostile.newPage();
const hErrors = [];
h.on('console', (m) => m.type() === 'error' && hErrors.push(m.text()));
h.on('pageerror', (e) => hErrors.push(String(e)));
await h.goto(base, { waitUntil: 'networkidle' });
await h.click('[data-act="tab"][data-tab="data"]');

// A row that is not a row. Before this it threw out of the click that pasted
// it: no dialog, no message, nothing to tell the leader what went wrong.
await readCode(h, rawCode({ v: 1, d: '2026-09-18', r: [['1', 'Ana', '', '', 0, ''], null] }));
await h.waitForSelector('#notices .notice.warn');
check('a code with a row missing is reported, not thrown',
  (await h.locator('#notices .notice.warn').last().innerText()).includes('damaged')
  && !(await h.locator('#shareDlg[open]').count()));

// A label colour goes into a style attribute, and esc() has no reason to
// escape a semicolon: unchecked, this is CSS on someone else's screen.
const hostile = 'red;position:fixed;inset:0;z-index:99';
await readCode(h, rawCode({
  v: 1, d: '2026-09-18', r: [], m: [],
  l: [['Workshop', hostile]], c: [['AA11111', 'Workshop', ''], ['BB22222', '', '']], p: [],
  // A crew and an untagged car and driver: the app's own colours for these
  // live in the stylesheet, so nothing but a label colour is written inline.
  dr: [['Ana', 1], ['Bo', 1]], dg: [['Monday', ['Ana', 'Bo']]],
}));
await h.waitForSelector('#shareDlg[open]');
await h.check('#shareDlg input[value="all"]');
await h.click('[data-act="share-apply"]');
await h.click('[data-act="tab"][data-tab="cars"]');
const styles = await h.evaluate(() =>
  [...document.querySelectorAll('[style*="--c"]')].map((el) => el.getAttribute('style')));
check('a colour out of a share code cannot smuggle CSS into the page',
  styles.length > 0 && styles.every((s) => /^--c:#[0-9a-f]{6}$/i.test(s.trim().replace(/;$/, ''))),
  styles.slice(0, 4).join(' | '));
check('and nothing it sent is laid over the page',
  (await h.evaluate(() => [...document.querySelectorAll('*')].every((el) => getComputedStyle(el).position !== 'fixed'))));
check('a crew and an untagged car and driver are part of that page',
  await h.evaluate(() => document.querySelectorAll('#tab-drivers .chip').length >= 2 && state.cars.some((c) => !c.labelId) && state.drivers.some((d) => !d.tagId)));
await h.click('[data-act="tab"][data-tab="plan"]');
const untagged = await h.evaluate(() => state.cars.find((c) => !c.labelId).id);
check("the rail's No tag dot writes no colour of its own",
  await h.evaluate((id) => document.querySelector(`#tab-plan [data-act="tag"][data-kind="car"][data-id="${id}"]`).closest('li').querySelector('.dot').getAttribute('style') === null, untagged));
await h.click(`#tab-plan [data-act="tag"][data-kind="car"][data-id="${untagged}"]`);
await h.waitForSelector('#tagMenu:not([hidden])');
check("and neither does the tag menu's first choice, No tag",
  await h.evaluate(() => document.querySelector('#tagMenu .tag-choice .dot').getAttribute('style') === null));
await h.keyboard.press('Escape');

// A date that is not a date printed as "//" across the top of the sheet.
const dateBefore = await h.evaluate(() => openDay);
await h.click('[data-act="tab"][data-tab="data"]');
await readCode(h, rawCode({ v: 1, d: 'the day after tomorrow', r: [['1', 'Ana', '', '', 0, '']] }));
await h.waitForSelector('#shareDlg[open]');
await h.click('[data-act="share-apply"]');
check('a date that is not a date leaves the day on screen alone',
  (await h.evaluate(() => openDay)) === dateBefore, await h.evaluate(() => openDay));
check('no console errors on the hostile-code PC', hErrors.length === 0, hErrors.join(' | '));
await pcHostile.close();

// --- the backup promise, when the browser has no room left ---
// Every destructive action in the app says "a backup is taken first". A
// snapshot that cannot be written has to say so: trimming the list and
// walking away leaves that sentence a lie with nothing on screen to correct it.
const pcFull = await browser.newContext();
const f = await pcFull.newPage();
const fErrors = [];
// Saving to a full localStorage logs on purpose; everything else is a failure.
f.on('console', (m) => m.type() === 'error' && !m.text().includes('localStorage save failed') && fErrors.push(m.text()));
f.on('pageerror', (e) => fErrors.push(String(e)));
await f.goto(base, { waitUntil: 'networkidle' });
const quota = await f.evaluate(() => {
  localStorage.removeItem('carcoord:backups');
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  // The last 64KB, a kilobyte at a time, so not even one small backup fits.
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  Store.snapshot(state, 'Will not fit');
  return { chunks, stored: Store.backups().length, said: Store.takeNotices().map((n) => n.text).join(' ') };
});
check('the test really did fill this browser up', quota.chunks > 0 && quota.chunks < 2000, `${quota.chunks} chunks`);
check('a backup that cannot fit says so rather than failing in silence',
  quota.stored === 0 && /storage is full/.test(quota.said), JSON.stringify(quota).slice(0, 240));

// --- one unreadable backup must not take every render down with it ---
await f.evaluate(() => {
  localStorage.clear();
  const t = new Date().toISOString();
  localStorage.setItem('carcoord:backups', JSON.stringify([
    { t, label: 'Half written', json: '{"routes":[' },
    { t, label: 'Whole', json: JSON.stringify({ schemaVersion: 3, date: '2026-09-18', labels: [], cars: [], positions: [], routes: [{ id: 'r1', name: '7' }] }) },
  ]));
});
await f.reload({ waitUntil: 'networkidle' });
await f.click('[data-act="tab"][data-tab="data"]');
// A third row joins them: the start-of-day snapshot this very load took.
const rowsF = f.locator('#tab-data .card:last-child tbody tr');
const halfRow = rowsF.filter({ hasText: 'Half written' });
const wholeRow = rowsF.filter({ hasText: 'Whole' });
check('a half-written backup is listed as unreadable, not crashed on',
  (await rowsF.count()) === 3 && (await halfRow.innerText()).includes('Unreadable'),
  `${await rowsF.count()} rows`);
check('and it has no Restore button to press', (await halfRow.locator('[data-act="restore"]').count()) === 0);
check('while the good one beside it still restores',
  (await wholeRow.locator('[data-act="restore"]').count()) === 1);
await wholeRow.locator('[data-act="restore"]').click();
await wholeRow.locator('[data-act="restore"]').click();
await f.click('[data-act="tab"][data-tab="plan"]');
check('and restoring it works', (await f.locator('#tab-plan tbody tr').count()) === 1);
check('no crash when a backup is only half there', fErrors.length === 0, fErrors.join(' | '));
await pcFull.close();

// --- the grid a route's driver and car are picked from ---
// Typed in out of order on purpose, and more than a dozen of them: what is
// under test is the alphabet, and how many can be seen at once. No Æ Ø Å here —
// where those sort depends on the PC's language, which is the point of them.
const pickNames = ['Zara Moe', 'Bo Lind', 'Hana Sol', 'Ana Ruiz', 'Ida Ngo', 'Cai Mensah', 'Efe Yilmaz',
  'Dee Okafor', 'Gus Hald', 'Fia Berg', 'Jon Kvam', 'Kai Lund', 'Liv Dahl'];
await page.evaluate((names) => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 4, date: nextWorkingDay(), qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Workshop', color: '#c62828' }],
  cars: [['c1', 'EL10002'], ['c2', 'AB12345'], ['c3', 'CD55555'], ['c4', 'AA11111']]
    .map(([id, reg]) => ({ id, reg, labelId: id === 'c3' ? 'L1' : '', note: '' })),
  positions: [{ id: 'p1', name: 'Spot 1', multi: false, labelId: '', note: '' }],
  routes: [
    { id: 'r1', name: '1', driver: '', carId: '', positionId: '', round: '', highlight: false, gapBefore: false },
    { id: 'r2', name: '2', driver: 'Bo Lind', carId: 'c4', positionId: '', round: '', highlight: false, gapBefore: false },
  ],
  drivers: names.map((name, i) => ({ id: `d${i}`, name, available: name !== 'Gus Hald', labelId: '', note: '' })),
  driverGroups: [], templates: [],
})), pickNames);
await page.reload({ waitUntil: 'networkidle' });
const pickRow = page.locator('#tab-plan tbody tr').first();
const picker = page.locator('#picker');
const shown = () => picker.locator('.pick-name').allInnerTexts();

await pickRow.locator('[data-field="driver"]').click();
same("clicking a route's driver opens the whole roster, A to Z", await shown(), [...pickNames].sort());
const inView = await picker.locator('.picker-grid').evaluate((g) => {
  const box = g.getBoundingClientRect();
  const seen = [...g.querySelectorAll('.pick')].filter((b) => {
    const r = b.getBoundingClientRect();
    return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
  });
  return { across: getComputedStyle(g).gridTemplateColumns.split(' ').length, seen: seen.length };
});
check('four across, with at least a dozen in view before any scrolling', inView.across === 4 && inView.seen >= 12, JSON.stringify(inView));
check('each name says where it stands: out on another route, or away',
  (await picker.locator('.pick', { hasText: 'Bo Lind' }).innerText()).includes('Route 2')
  && (await picker.locator('.pick', { hasText: 'Gus Hald' }).innerText()).includes('Away'));

await pickRow.locator('[data-field="driver"]').pressSequentially('li');
same('typing narrows it', await shown(), ['Bo Lind', 'Liv Dahl']);
await picker.locator('.pick', { hasText: 'Liv Dahl' }).click();
check('picking a name writes it on the route and closes the grid',
  (await pickRow.locator('[data-field="driver"]').inputValue()) === 'Liv Dahl' && await picker.isHidden());
await pickRow.locator('[data-field="driver"]').fill('Somebody New');
check('a name nobody on the roster has is kept as typed, with no grid in the way',
  (await pickRow.locator('[data-field="driver"]').inputValue()) === 'Somebody New' && await picker.isHidden());

await pickRow.locator('[data-field="driver"]').fill('');
await pickRow.locator('[data-field="driver"]').press('ArrowDown');
await page.keyboard.press('ArrowRight');
await page.keyboard.press('Enter');
check('the keyboard does it too: down into the grid, across, Enter — and back in the box',
  (await pickRow.locator('[data-field="driver"]').inputValue()) === 'Bo Lind'
  && await page.evaluate(() => document.activeElement?.dataset.field === 'driver'),
  await pickRow.locator('[data-field="driver"]').inputValue());

await pickRow.locator('[data-field="carId"]').click();
same('the cars open as the same grid, A to Z', await shown(), ['AA11111', 'AB12345', 'CD55555', 'EL10002']);
check('and say which is out and which is marked',
  (await picker.locator('.pick', { hasText: 'AA11111' }).innerText()).includes('Route 2')
  && (await picker.locator('.pick', { hasText: 'CD55555' }).innerText()).includes('Workshop'));
same('the dropdown underneath is in the same order, for the arrow keys',
  await pickRow.locator('[data-field="carId"] option').allInnerTexts(),
  ['-', 'AA11111 · on route 2', 'AB12345', 'CD55555 · Workshop', 'EL10002']);
await picker.locator('.pick', { hasText: 'AB12345' }).click();
check('picking a car puts it on the route', (await pickRow.locator('[data-field="carId"]').inputValue()) === 'c2' && await picker.isHidden());
await pickRow.locator('[data-field="carId"]').click();
await picker.locator('[data-pick=""]').click();
check('and No car takes it off again', (await pickRow.locator('[data-field="carId"]').inputValue()) === '');
await pickRow.locator('[data-field="carId"]').click();
await page.keyboard.press('Escape');
check('Escape closes the grid', await picker.isHidden());
await pickRow.locator('[data-field="carId"]').click();
await page.click('#tab-plan thead');
check('and so does a click anywhere else', await picker.isHidden());

// --- the save file is never written over unread ---
// The save file's handle lives in IndexedDB, which cannot hold a stand-in with
// methods, so each case puts one straight onto Store.file: the state init()
// leaves after a restart, a handle whose permission is back to "prompt". What
// decides the answer is what the page started from, and whether the "check the
// file first" marker survived, which the reloads before each case set up.
// Its days moved to the same weekdays in 2099, so the plan is never a passed
// day, which would open the next working day instead.
const devPlan = (await readFile(new URL('./fixtures/dev-data.json', import.meta.url), 'utf8')).replaceAll('2026-12-21', '2099-12-21').replaceAll('2026-12-22', '2099-12-22');
const pcFile = await browser.newContext();
const fp = await pcFile.newPage();
const fpErrors = [];
fp.on('console', (m) => m.type() === 'error' && fpErrors.push(m.text()));
fp.on('pageerror', (e) => fpErrors.push(String(e)));
const linkStandIn = (pg, text, opts = {}) => pg.evaluate(([text, opts]) => {
  const disk = window.__disk = { text, writes: 0, throwRead: !!opts.throwRead, lastModified: Date.parse('2026-09-27T15:00:00') };
  if (typeof window.showSaveFilePicker !== 'function') window.showSaveFilePicker = async () => { throw new Error('not in this test'); };
  let perm = opts.perm || 'prompt';
  Store.file.handle = {
    name: 'car-coordinator.json',
    queryPermission: async () => perm,
    requestPermission: async () => (perm = 'granted'),
    getFile: async () => {
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      if (disk.throwRead) throw new DOMException('offline placeholder', 'NotReadableError');
      return new File([disk.text], 'car-coordinator.json', { lastModified: disk.lastModified });
    },
    createWritable: async () => {
      let out = '';
      return { write: async (t) => { out += t; }, close: async () => { disk.text = out; disk.writes++; }, abort: async () => {} };
    },
  };
  Store.file.name = 'car-coordinator.json';
  Store.file.permission = perm;
  Store.file.hold = null;
  render();
}, [text, opts]);
const onData = (pg) => pg.evaluate(() => { tab = 'data'; render(); });
const reconnect = async (pg) => {
  await onData(pg);
  await pg.click('[data-act="reconnect-file"]');
  await pg.waitForFunction(() => Store.file.permission === 'granted');
};
const disk = (pg) => pg.evaluate(() => ({ ...window.__disk, backups: Store.backups(), hold: Store.file.hold && Store.file.hold.kind,
  marker: localStorage.getItem('carcoord:pref:fileNeedsCheck') }));
const settle = (pg) => pg.evaluate(async () => { save(); await Store.flush(); });
const fresh = async (pg) => { await pg.evaluate(() => localStorage.clear()); await pg.reload({ waitUntil: 'networkidle' }); };

// 1. A browser with nothing of its own: the file is the only copy.
await fp.goto(base, { waitUntil: 'networkidle' });
await linkStandIn(fp, devPlan);
await reconnect(fp);
check('Reconnect on an empty browser asks instead of writing',
  (await fp.locator('[data-act="file-keep-file"]').isVisible()) && (await disk(fp)).writes === 0);
const ask = await fp.locator('#tab-data .card').first().innerText();
check('and says what the file and the screen each hold', ask.includes('17 cars') && ask.includes('0 cars'), ask.replace(/\s+/g, ' '));
await fp.evaluate(() => { state.routes[0].driver = 'Typed while asking'; });
await settle(fp);
check('nothing reaches the file while the question is up', (await disk(fp)).writes === 0);
await fp.click('[data-act="file-keep-file"]');
const loaded = await disk(fp);
check('Load the file brings its plan back', await fp.evaluate(() => state.cars.length === 17 && state.routes[0].driver === 'Anders'));
check('and leaves the file exactly as it was', loaded.text === devPlan && loaded.writes === 0);
const screenCopy = loaded.backups.find((b) => b.label === 'Before loading the save file');
check('and what was on screen went into Backups first', screenCopy && JSON.parse(screenCopy.json).routes[0].driver === 'Typed while asking',
  loaded.backups.map((b) => b.label).join(' | '));
check('and the file counts as checked from then on', loaded.marker === null && loaded.hold === null);

// 2. The loss the first version of this fix let through: typing after an
// unreadable save, then a reload, used to count as a plan of this browser's own.
await fp.evaluate(() => localStorage.setItem('carcoord:v1', '{not json at all'));
await fp.reload({ waitUntil: 'networkidle' });
await fp.evaluate(() => { state.routes[0].driver = 'Typed after the warning'; save(); });
await fp.reload({ waitUntil: 'networkidle' });
check('a plan typed after an unreadable save still reads as usable on reload', await fp.evaluate(() => Store.hasUsableLocalData()));
await linkStandIn(fp, devPlan);
await reconnect(fp);
check('but Reconnect still asks, one reload later', (await fp.locator('[data-act="file-keep-screen"]').isVisible()) && (await disk(fp)).writes === 0);
await fp.click('[data-act="file-keep-screen"]');
const written = await disk(fp);
check('Write this screen puts the screen in the file', written.writes === 1 && JSON.parse(written.text).routes[0].driver === 'Typed after the warning');
const overwritten = written.backups.find((b) => b.label === 'The save file, before it was written over');
check('and what the file held went into Backups first', overwritten && JSON.parse(overwritten.json).routes[0].driver === 'Anders',
  written.backups.map((b) => b.label).join(' | '));

// 3. A file that cannot be read is held, not treated as empty.
await fresh(fp);
await linkStandIn(fp, devPlan, { throwRead: true });
await reconnect(fp);
const unread = await disk(fp);
check('a file that cannot be read is held, not written over', unread.hold === 'unreadable' && unread.writes === 0,
  (await fp.locator('#tab-data .card').first().innerText()).replace(/\s+/g, ' '));
await fp.evaluate(() => { window.__disk.throwRead = false; });
await fp.click('[data-act="reconnect-file"]');
await fp.waitForFunction(() => Store.file.hold && Store.file.hold.kind === 'differs', null, { timeout: 3000 }).catch(() => {});
check('and Try again reads it and asks', (await disk(fp)).hold === 'differs' && (await disk(fp)).writes === 0);
await fp.click('[data-act="unlink-file"]');
const unlinked = await disk(fp);
check('Stop using this file lets it go with nothing written', unlinked.writes === 0 && unlinked.hold === null && unlinked.marker === null
  && await fp.evaluate(() => Store.file.handle === null));

// 4. Something that is not a plan (a half-synced copy) is held too, and only
// two deliberate clicks write over it.
await fresh(fp);
await linkStandIn(fp, devPlan.slice(0, -200));
await reconnect(fp);
check('a file that is not a plan is held', (await disk(fp)).hold === 'notPlan' && (await disk(fp)).writes === 0);
await fp.click('[data-act="file-overwrite"]');
check('one click on Write this screen over it writes nothing', (await disk(fp)).writes === 0);
await fp.click('[data-act="file-overwrite"]');
check('the second one does', (await disk(fp)).writes === 1 && (await disk(fp)).hold === null);

// 5. No copy in Backups, no overwrite.
await fresh(fp);
await linkStandIn(fp, devPlan);
await reconnect(fp);
await fp.evaluate(() => {
  const real = Storage.prototype.setItem;
  window.__realSetItem = real;
  Storage.prototype.setItem = function (k, v) { if (k === 'carcoord:backups') throw new DOMException('full', 'QuotaExceededError'); return real.call(this, k, v); };
});
await fp.click('[data-act="file-keep-screen"]');
const full = await disk(fp);
await fp.evaluate(() => { Storage.prototype.setItem = window.__realSetItem; });
check('with Backups full, Write this screen writes nothing and keeps asking', full.writes === 0 && full.hold === 'differs');
check('and says why', (await fp.locator('#notices').innerText()).includes('storage is full'));

// 6. A file that already holds the plan on screen is left alone, even when
// every id in it is different (another PC, or a fresh start, mints its own).
await fresh(fp);
await fp.evaluate((text) => { state = Store.parseImport(text, defaults).state; render(); }, devPlan);
const renamed = devPlan.replace(/"((?:lbl|pos|car|drv|grp|rt|tpl)-[a-z0-9]+)"/g, '"x-$1"');
await linkStandIn(fp, renamed);
await reconnect(fp);
const alike = await disk(fp);
check('a file holding the same plan under other ids: no question, no write', alike.hold === null && alike.writes === 0 && alike.marker === null);

// 7. An edit queued just before Reconnect cannot reach the file while it is read.
await fresh(fp);
await linkStandIn(fp, devPlan, { delay: 1200 });
await onData(fp);
await fp.evaluate(() => { state.routes[0].driver = 'Queued before Reconnect'; save(); });
await fp.click('[data-act="reconnect-file"]');
await fp.waitForFunction(() => Store.file.permission === 'granted', null, { timeout: 5000 });
await fp.waitForTimeout(200);
const queued = await disk(fp);
check('a write queued just before Reconnect does not slip in while the file is read', queued.writes === 0 && queued.hold === 'differs');

// 8. Start-up recovery reads the same three ways.
await fresh(fp);
await linkStandIn(fp, devPlan, { perm: 'granted' });
const rec = await fp.evaluate(async () => { const s = await Store.recoverFromFile(defaults); return { cars: s && s.cars.length, marker: localStorage.getItem('carcoord:pref:fileNeedsCheck') }; });
check('recovery at start-up reads the plan back and counts the file as checked', rec.cars === 17 && rec.marker === null);
await fresh(fp);
await linkStandIn(fp, devPlan.slice(0, -200), { perm: 'granted' });
check('recovery from a file that is not a plan holds it', await fp.evaluate(async () => (await Store.recoverFromFile(defaults)) === null && Store.file.hold.kind === 'notPlan'));
await settle(fp);
check('and the first save does not reach it', (await disk(fp)).writes === 0);

// 9. A plan recovered from the file descends from it: edits made since are
// written without asking, as they always were.
await fresh(fp);
await linkStandIn(fp, devPlan, { perm: 'granted' });
await fp.evaluate(async () => { state = await Store.recoverFromFile(defaults); state.routes[0].driver = 'Edited after recovery'; Store.file.permission = 'prompt'; save(); render(); });
await reconnect(fp);
await settle(fp);
const recovered = await disk(fp);
check('a plan recovered from the file and then edited reconnects without asking',
  recovered.hold === null && recovered.writes >= 1 && JSON.parse(recovered.text).routes[0].driver === 'Edited after recovery');

// 10. At start-up, a plan of this browser's own but a file never checked
// against it, with the file already writable: checked before the first save.
await fp.evaluate((text) => {
  const s = Store.parseImport(text, defaults).state;
  s.routes[0].driver = 'Saved since the loss';
  localStorage.setItem('carcoord:v1', JSON.stringify(s));
  localStorage.setItem('carcoord:pref:fileNeedsCheck', '1');
}, devPlan);
await fp.reload({ waitUntil: 'networkidle' });
await linkStandIn(fp, devPlan, { perm: 'granted' });
await fp.evaluate(() => Store.checkFileAtStart(state, defaults));
await settle(fp);
const atStart = await disk(fp);
check('an unchecked file writable at start-up is checked before the first save', atStart.hold === 'differs' && atStart.writes === 0);

// 11. Try again reads the file with the permission already granted: an edit
// typed during that read must still not reach the file.
await fresh(fp);
await linkStandIn(fp, devPlan, { throwRead: true });
await reconnect(fp);
await fp.evaluate(() => { window.__disk.throwRead = false; });
await fp.evaluate(() => {   // a slow read from here on, like an online-only OneDrive file
  const h = Store.file.handle, get = h.getFile;
  h.getFile = async () => { await new Promise((r) => setTimeout(r, 1500)); return get(); };
});
await fp.click('[data-act="reconnect-file"]');
await fp.evaluate(() => { state.routes[0].driver = 'Typed during Try again'; save(); });
await fp.waitForTimeout(1100);
check('an edit typed while Try again reads the file does not reach it', (await disk(fp)).writes === 0);
await fp.waitForFunction(() => Store.file.hold && Store.file.hold.kind === 'differs', null, { timeout: 4000 }).catch(() => {});
check('and the question still comes', (await disk(fp)).hold === 'differs' && (await disk(fp)).writes === 0);

// 12. The same during start-up recovery, which reads the file too.
await fresh(fp);
await linkStandIn(fp, devPlan, { perm: 'granted', delay: 1500 });
await fp.evaluate(() => { window.__recovering = Store.recoverFromFile(defaults); state.routes[0].driver = 'Typed during recovery'; save(); });
await fp.waitForTimeout(1100);
check('an edit typed while start-up recovery reads the file does not reach it', (await disk(fp)).writes === 0);
check('and recovery still brings the plan back', await fp.evaluate(async () => (await window.__recovering).cars.length === 17));

// 13. A hold raised at start-up is said on the day plan, not only on the Data tab.
await fp.evaluate((text) => {
  const s = Store.parseImport(text, defaults).state;
  s.routes[0].driver = 'Saved since the loss';
  localStorage.setItem('carcoord:v1', JSON.stringify(s));
  localStorage.setItem('carcoord:pref:fileNeedsCheck', '1');
}, devPlan);
await fp.reload({ waitUntil: 'networkidle' });
await linkStandIn(fp, devPlan, { perm: 'granted' });
await fp.evaluate(async () => { tab = 'plan'; await Store.checkFileAtStart(state, defaults); noteFileHold(); render(); });
const v1BeforeOffer = await fp.evaluate(() => localStorage.getItem('carcoord:v1'));
check('a hold raised at start-up is named on the day plan', (await fp.locator('#notices').innerText()).includes('Saving to car-coordinator.json is paused'));
await fp.click('#notices [data-act="show-data"]');
check('and its button opens the question without saving anything',
  (await fp.locator('[data-act="file-keep-file"]').isVisible()) && (await fp.evaluate(() => localStorage.getItem('carcoord:v1'))) === v1BeforeOffer);

// 14. The unreadable-save warning sends you to Backups on the Data tab; going
// there must not put the empty screen over the plan it could not read.
await fp.evaluate(() => localStorage.setItem('carcoord:v1', '{not json at all'));
await fp.reload({ waitUntil: 'networkidle' });
await fp.click('[data-act="tab"][data-tab="data"]');
await fp.click('[data-act="tab"][data-tab="plan"]');
check('switching tabs after an unreadable save leaves it as it was', (await fp.evaluate(() => localStorage.getItem('carcoord:v1'))) === '{not json at all');

// 15. Choose save file… offers existing files too. Picking the old save file
// after a loss must not replace it unread; a new, empty file is just written.
await fresh(fp);
await linkStandIn(fp, devPlan);
await fp.evaluate(() => { const h = Store.file.handle; Store.file.handle = null; Store.file.permission = 'none'; window.showSaveFilePicker = async () => h; render(); });
await onData(fp);
await fp.click('[data-act="link-file"]');
await fp.waitForFunction(() => Store.file.hold && Store.file.hold.kind !== 'checking', null, { timeout: 3000 }).catch(() => {});
check('choosing an existing save file that holds another plan asks first', (await disk(fp)).hold === 'differs' && (await disk(fp)).writes === 0);
await fresh(fp);
await linkStandIn(fp, '');
await fp.evaluate(() => { const h = Store.file.handle; Store.file.handle = null; Store.file.permission = 'none'; window.showSaveFilePicker = async () => h; render(); });
await onData(fp);
await fp.click('[data-act="link-file"]');
await fp.waitForFunction(() => window.__disk.writes > 0, null, { timeout: 3000 }).catch(() => {});
check('a new, empty save file is written straight away', (await disk(fp)).writes === 1 && (await disk(fp)).hold === null);

// 16. A browser that started from a plan of its own keeps it up to date, as before.
await fp.evaluate((text) => { localStorage.clear(); localStorage.setItem('carcoord:v1', JSON.stringify(Store.parseImport(text, defaults).state)); }, devPlan);
await fp.reload({ waitUntil: 'networkidle' });
await linkStandIn(fp, JSON.stringify({ schemaVersion: 4, date: '2026-01-01', cars: [], routes: [] }));
await reconnect(fp);
const kept = await disk(fp);
check('with a plan of its own, Reconnect writes it to the file without asking',
  kept.writes === 1 && JSON.parse(kept.text).cars.length === 17 && kept.hold === null);
check('the save-file cases log no console errors', fpErrors.length === 0, fpErrors.join(' | '));
await pcFile.close();

// --- the update note's pieces in the Store ---
// On a context of its own, so what it stores cannot leak into the cases above.
const pcNote = await browser.newContext();
const un = await pcNote.newPage();
const unErrors = [];
un.on('console', (m) => m.type() === 'error' && unErrors.push(m.text()));
un.on('pageerror', (e) => unErrors.push(String(e)));
await un.goto(base, { waitUntil: 'networkidle' });

// A per-browser pref is stored beside the plan, never in it.
const prefTrip = await un.evaluate(() => {
  const stored = Store.setPref('smokeTest', 'a value');
  const back = Store.pref('smokeTest');
  const raw = localStorage.getItem('carcoord:pref:smokeTest');
  Store.setPref('smokeTest', null);
  return { stored, back, raw, gone: Store.pref('smokeTest'), unset: Store.pref('neverSet') };
});
same('a pref round-trips, and null removes it', prefTrip, { stored: true, back: 'a value', raw: 'a value', gone: null, unset: null });
await un.evaluate(() => { Store.setPref('seenUpdate', '0.0.1'); Store.setPref('fileNeedsCheck', '1'); save(); tab = 'data'; render(); });
const [prefExport] = await Promise.all([un.waitForEvent('download'), un.click('[data-act="export"]')]);
const prefExported = await readFile(await prefExport.path(), 'utf8');
check('an Export carries no pref', !/seenUpdate|fileNeedsCheck|carcoord:pref/.test(prefExported)
  && !Object.keys(JSON.parse(prefExported)).some((k) => /pref|seen/i.test(k)), Object.keys(JSON.parse(prefExported)).join(','));
await un.evaluate(() => { localStorage.clear(); });
await un.reload({ waitUntil: 'networkidle' });

// Load trouble describes the load, not what happens after it.
await un.setInputFiles('#importFile', { name: 'newer.json', mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({ schemaVersion: 99, date: '2026-01-01', cars: [{ id: 'c1', reg: 'NEW1' }], positions: [], labels: [], routes: [] })) });
await un.waitForFunction(() => state.cars.length === 1);
check('importing newer data is not load trouble', await un.evaluate(() => Store.loadTrouble() === false));
// The saved text, whatever it is, exactly as stored.
for (const text of ['{not json', '{"schemaVersion":4,"date":"2026-09-29","cars":[],"routes":[]}   ', '[]']) {
  await un.evaluate((t) => localStorage.setItem('carcoord:v1', t), text);
  await un.reload({ waitUntil: 'networkidle' });
  check(`savedText() returns ${JSON.stringify(text)} byte for byte`, (await un.evaluate(() => Store.savedText())) === text);
}
await un.evaluate(() => { localStorage.clear(); });

// --- archives: the untouched copy, outside the rolling Backups ---
// A plan saved with a layout of its own, so a copy normalised on the way
// through would show.
const oddText = '{"schemaVersion":4, "date":"2026-09-29","cars":[{"id":"c1","reg":"ARC1","extra":"kept"}],  "routes":[]}';
await un.evaluate((t) => localStorage.setItem('carcoord:v1', t), oddText);
await un.reload({ waitUntil: 'networkidle' });
const byteCopy = await un.evaluate(() => {
  const r = Store.archive({ kind: 'update', from: 'test', to: 'byte-copy', t: new Date().toISOString(), text: Store.savedText() });
  const mine = Store.archives().find((a) => a.to === 'byte-copy');
  return { ok: r.ok, same: !!mine && mine.text === localStorage.getItem('carcoord:v1'),
    stored: JSON.parse(localStorage.getItem('carcoord:archives')).some((a) => a.to === 'byte-copy' && a.text === localStorage.getItem('carcoord:v1')) };
});
check('an update archive holds the saved text byte for byte', byteCopy.ok && byteCopy.same && byteCopy.stored, JSON.stringify(byteCopy));

const arch = (kind, to, text = `{"routes":[],"to":"${to}"}`) => ({ kind, from: kind === 'update' ? 'before' : null, to: kind === 'update' ? to : null, t: `2026-09-2${to === null ? 0 : String(to).slice(-1)}T08:00:00.000Z`, text });
const fourth = await un.evaluate(([u1, u2, r, u3, u4]) => {
  localStorage.setItem('carcoord:archives', JSON.stringify([u3, r, u2, u1]));
  const res = Store.archive(u4);
  return { res, kept: Store.archives().map((a) => a.kind === 'rescue' ? 'rescue' : a.to) };
}, [arch('update', 'u1'), arch('update', 'u2'), arch('rescue', null, '{broken'), arch('update', 'u3'), arch('update', 'u4')]);
same('a fourth update archive drops only the oldest, and the rescue stays; trimming to three is not counted as making room', fourth, { res: { ok: true, dropped: 0 }, kept: ['u4', 'u3', 'rescue', 'u2'] });
const newRescue = await un.evaluate(([r2]) => { Store.archive(r2); return Store.archives().map((a) => a.kind === 'rescue' ? a.text : a.to); }, [arch('rescue', null, '{broken again')]);
same('a new rescue replaces the old one and keeps every update archive', newRescue, ['{broken again', 'u4', 'u3', 'u2']);

// An unreadable save is copied the moment it is found, before any change.
await un.evaluate(() => { localStorage.clear(); localStorage.setItem('carcoord:v1', '{"routes":[{"name":"lost'); });
await un.reload({ waitUntil: 'networkidle' });
const rescued = await un.evaluate(() => Store.archives().filter((a) => a.kind === 'rescue').map((a) => a.text));
same('an unreadable save is rescued as it loads', rescued, ['{"routes":[{"name":"lost']);
check('and the warning points at Archives', (await un.locator('#notices .notice.warn').innerText()).includes('An untouched copy is kept in Archives on the Data tab'),
  await un.locator('#notices').innerText());
check('and links to the recovery page', (await un.locator('#notices .notice.warn a[href="recover.html"]').count()) === 1);
const rescueStored = await un.evaluate(() => localStorage.getItem('carcoord:archives'));
await un.reload({ waitUntil: 'networkidle' });
check('a reload on the same unreadable save keeps one copy, and leaves Archives byte for byte as they were',
  (await un.evaluate(() => Store.archives().length)) === 1 && (await un.evaluate(() => localStorage.getItem('carcoord:archives'))) === rescueStored);
await un.evaluate(() => { state.routes[0].driver = 'Typed after the loss'; save(); });
await un.reload({ waitUntil: 'networkidle' });
same('the first change afterwards leaves the rescue intact',
  await un.evaluate(() => Store.archives().filter((a) => a.kind === 'rescue').map((a) => a.text)), ['{"routes":[{"name":"lost']);

// The same unreadable text found again by another version is recorded
// again under this one (with a new time), still as one copy.
const reRescue = '{"routes":[{"name":"found by an older version';
await un.evaluate((x) => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', x);
  localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'rescue', from: null, to: null, during: '0.0.1', t: '2026-09-01T00:00:00.000Z', text: x }]));
}, reRescue);
await un.reload({ waitUntil: 'networkidle' });
const reRecorded = await un.evaluate(() => ({ v: APP_VERSION, list: Store.archives().map((a) => [a.kind, a.during, a.text, a.t !== '2026-09-01T00:00:00.000Z']) }));
same('the same unreadable text found by another version is recorded once, under this one',
  reRecorded.list, [['rescue', reRecorded.v, reRescue, true]]);
// And with no room even for that, the copy already there still counts:
// the text is kept, so the warning still says so, and nothing is touched.
const stillKept = await un.evaluate((x) => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', x);
  localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'rescue', during: '0', text: x }]));
  localStorage.setItem('carcoord:backups', JSON.stringify([{ t: new Date().toISOString(), label: 'Start of day', json: '{"routes":[]}' }]));
  try { for (let c = 0; c < 2000; c++) localStorage.setItem(`fill:${c}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  try { for (let i = 0; i < 100000; i++) localStorage.setItem(`g${i}`, 'x'.repeat(8)); } catch { /* full to the last few bytes */ }
  return localStorage.getItem('carcoord:archives');
}, reRescue);
await un.reload({ waitUntil: 'networkidle' });
const stillSaid = await un.locator('#notices .notice.warn', { hasText: 'could not be read' }).innerText();
const stillArchives = await un.evaluate(() => localStorage.getItem('carcoord:archives'));
await un.evaluate(() => {
  for (let i = 0; i < 2000; i++) localStorage.removeItem(`fill:${i}`);
  for (let i = 0; i < 4000; i++) localStorage.removeItem(`grain:${i}`);
  for (let i = 0; i < 100000; i++) localStorage.removeItem(`g${i}`);
});
check('with no room to record it again, the copy already kept still counts, untouched',
  stillArchives === stillKept && stillSaid.includes('An untouched copy is kept in Archives'), `${stillArchives === stillKept} ${stillSaid}`);

// A rescue that only fits once an update copy makes room says so.
const roomForRescue = await un.evaluate(() => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', `{"routes":[${'x'.repeat(100 * 1024)}`);
  localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'update', from: 'a', to: 'b', t: '2026-09-01T00:00:00.000Z', text: 'u'.repeat(200 * 1024) }]));
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  return chunks;
});
await un.reload({ waitUntil: 'networkidle' });
const roomSaid = await un.locator('#notices .notice.warn', { hasText: 'could not be read' }).innerText();
const roomKept = await un.evaluate(() => Store.archives().map((a) => a.kind));
await un.evaluate(() => { for (let i = 0; i < 2000; i++) localStorage.removeItem(`fill:${i}`); for (let i = 0; i < 4000; i++) localStorage.removeItem(`grain:${i}`); });
check('a rescue that makes room says which copy went', roomForRescue > 0 && roomSaid.includes('An untouched copy is kept in Archives')
  && roomSaid.includes('To make room, 1 older copy in Archives was removed.') && JSON.stringify(roomKept) === '["rescue"]', `${JSON.stringify(roomKept)} ${roomSaid}`);

// A rescue that cannot fit even then: nothing is touched, and the warning
// keeps its old words, because the first change really will overwrite it.
const noFit = await un.evaluate(() => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', `{"routes":[${'y'.repeat(300 * 1024)}`);
  // Today's start-of-day backup is already there, so the load takes none.
  localStorage.setItem('carcoord:backups', JSON.stringify([{ t: new Date().toISOString(), label: 'Start of day', json: '{"routes":[]}' }]));
  localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'update', from: 'a', to: 'b', t: '2026-09-01T00:00:00.000Z', text: '{"routes":[]}' }]));
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  return { chunks, kept: ['carcoord:v1', 'carcoord:backups', 'carcoord:archives'].map((k) => localStorage.getItem(k)) };
});
await un.reload({ waitUntil: 'networkidle' });
const noFitAfter = await un.evaluate(() => ['carcoord:v1', 'carcoord:backups', 'carcoord:archives'].map((k) => localStorage.getItem(k)));
const noFitSaid = await un.locator('#notices .notice.warn', { hasText: 'could not be read' }).innerText();
const noFitLinks = await un.locator('#notices a[href="recover.html"]').count();
await un.evaluate(() => { for (let i = 0; i < 2000; i++) localStorage.removeItem(`fill:${i}`); for (let i = 0; i < 4000; i++) localStorage.removeItem(`grain:${i}`); });
same('a rescue that cannot fit leaves the plan, Backups and Archives byte for byte',
  noFitAfter.map((v, i) => v === noFit.kept[i]), [true, true, true]);
check('and the warning says the first change will overwrite it, with one link to the recovery page',
  noFit.chunks > 0 && noFitSaid.includes('the first change you make will overwrite it') && !noFitSaid.includes('An untouched copy is kept') && noFitLinks === 1,
  `${noFitLinks} links: ${noFitSaid}`);

// Twelve new backups, the whole rolling list, push no archive out.
const rolled = await un.evaluate(([u1, u2]) => {
  localStorage.setItem('carcoord:archives', JSON.stringify([u2, JSON.parse(localStorage.getItem('carcoord:archives')).find((a) => a.kind === 'rescue'), u1]));
  const before = localStorage.getItem('carcoord:archives');
  for (let i = 0; i < 13; i++) Store.snapshot({ ...state, date: `2026-10-${String(i + 1).padStart(2, '0')}` }, `Roll ${i}`);
  return { backups: Store.backups().length, same: localStorage.getItem('carcoord:archives') === before };
}, [arch('update', 'u1'), arch('update', 'u2')]);
check('twelve new backups leave every archive in place', rolled.backups === 12 && rolled.same, JSON.stringify(rolled));

// With this browser's storage really full, an archive that cannot fit is not
// written at all, and nothing else is touched to make room.
const fullArchive = await un.evaluate(() => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', JSON.stringify({ schemaVersion: 4, date: nextWorkingDay(), cars: [], routes: [] }));
  localStorage.setItem('carcoord:backups', JSON.stringify([{ t: new Date().toISOString(), label: 'Kept', json: '{"routes":[]}' }]));
  const big = (c, n) => c.repeat(n * 1024);
  localStorage.setItem('carcoord:archives', JSON.stringify([
    { kind: 'update', from: 'b', to: 'B', t: '2026-09-02T00:00:00.000Z', text: big('b', 200) },
    { kind: 'update', from: 'a', to: 'A', t: '2026-09-01T00:00:00.000Z', text: big('a', 200) },
    // Last in the list, where a loop that dropped from the end regardless
    // of kind would take it first.
    { kind: 'rescue', from: null, to: null, t: '2026-08-31T00:00:00.000Z', text: '{kept' },
  ]));
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  const keys = ['carcoord:archives', 'carcoord:v1', 'carcoord:backups'];
  const before = keys.map((k) => localStorage.getItem(k));
  const tooBig = Store.archive({ kind: 'update', from: 'B', to: 'N', t: new Date().toISOString(), text: big('n', 450) });
  const untouched = keys.map((k, i) => localStorage.getItem(k) === before[i]);
  // One that fits once the oldest has made room: the newer one stays.
  const fits = Store.archive({ kind: 'update', from: 'B', to: 'M', t: new Date().toISOString(), text: big('m', 150) });
  const after = Store.archives().map((a) => (a.kind === 'rescue' ? a.text : a.to));
  for (let i = 0; i < chunks; i++) localStorage.removeItem(`fill:${i}`);
  for (let i = 0; i < 4000; i++) localStorage.removeItem(`grain:${i}`);
  return { chunks, tooBig, untouched, fits, after };
});
check('the archive test really did fill this browser up', fullArchive.chunks > 0 && fullArchive.chunks < 2000, `${fullArchive.chunks} chunks`);
same('an archive that does not fit leaves the archives, the plan and the Backups byte for byte',
  { tooBig: fullArchive.tooBig, untouched: fullArchive.untouched }, { tooBig: { ok: false, dropped: 0 }, untouched: [true, true, true] });
same('and one that fits once the oldest update copy makes room keeps the newer one, and the rescue', { fits: fullArchive.fits, after: fullArchive.after }, { fits: { ok: true, dropped: 1 }, after: ['M', 'B', '{kept'] });
await un.evaluate(() => { localStorage.clear(); });

// --- a notice line can carry a heading, and the update note has a style ---
await un.evaluate(() => {
  notices = [];   // only the made-up note, whatever the last load raised
  note('update', 'Updated to <b>9.9.9</b>.', null, [{ head: 'What\'s new in <i>9.9.9</i>:', text: 'Something <b>bold</b>.' }, 'A plain <b>line</b>.']);
  render();
});
const synth = un.locator('#notices .notice.update');
const synthShape = await synth.evaluate((n) => ({
  bold: [...n.querySelectorAll('b')].map((b) => b.textContent),
  italic: n.querySelectorAll('i').length,
  text: n.querySelector('.say').textContent,
  buttons: [...n.querySelectorAll('button')].map((b) => b.textContent),
}));
same('an update note escapes what it is given, and sets only each line\'s heading in bold', synthShape, {
  bold: ['What\'s new in <i>9.9.9</i>:'], italic: 0,
  text: 'Updated to <b>9.9.9</b>.What\'s new in <i>9.9.9</i>: Something <b>bold</b>.A plain <b>line</b>.', buttons: ['\u2715'] });
check('it looks like the top bar: ink, with a hi-vis edge', await synth.evaluate((n) => {
  const cs = getComputedStyle(n);
  return cs.backgroundColor === 'rgb(26, 28, 30)' && cs.borderLeftColor === 'rgb(255, 212, 0)';
}));
// The note's white text must not reach its white \u2715 button.
check('and its \u2715 can be read', await synth.evaluate((n) => {
  const b = getComputedStyle(n.querySelector('[data-act="dismiss"]'));
  return b.color !== b.backgroundColor;
}));
await synth.locator('[data-act="dismiss"]').click();
check('and \u2715 takes it away', (await un.locator('#notices .notice.update').count()) === 0);

// --- who sees the note, and who gets an archive: the rules on their own ---
await un.goto(base, { waitUntil: 'networkidle' });
const rules = await un.evaluate(() => {
  const all = () => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } return JSON.stringify(o); };
  const before = all();
  const R = (version, must) => ({ version, title: `t${version}`, changed: 'c', affects: 'a', data: 'd', ...(must ? { must: true } : {}) });
  const list = [R('0.6.0'), R('0.5.0', true), R('0.4.0'), R('0.3.0'), R('0.2.5', true)];
  const base = { version: '0.6.0', releases: list, seen: null, firstRun: false, trouble: false, link: false };
  const run = (over) => {
    const r = updateNoteFor({ ...base, ...over });
    return { full: r.show && r.show.full.map((e) => e.version), more: r.show && r.show.more, mark: r.mark };
  };
  const out = {
    seenThis: run({ seen: '0.6.0' }),
    firstRun: run({ firstRun: true }),
    firstRunByLink: run({ firstRun: true, link: true }),
    trouble: run({ trouble: true }),
    troubleAndLink: run({ trouble: true, link: true }),
    link: run({ link: true }),
    downgrade: run({ seen: '9.9.9' }),
    staleList: run({ releases: list.slice(1) }),
    noList: run({ releases: undefined }),
    allUnseen: run({}),
    unknownMarker: run({ seen: '0.1.0' }),
    fromListed: run({ seen: '0.4.0' }),
    mustBeyondThree: run({ releases: [R('0.6.0', true), R('0.5.0'), R('0.4.0', true), R('0.3.0', true), R('0.2.5', true)] }),
    tenAfterNine: run({ version: '0.10.0', releases: [R('0.10.0'), R('0.9.0')], seen: '0.9.0' }),
    nineIsNotNewer: run({ version: '0.10.0', releases: [R('0.10.0'), R('0.9.0')], seen: '0.10.0' }),
    tenIsNewerThanNine: run({ version: '0.9.0', releases: [R('0.9.0')], seen: '0.10.0' }),
  };
  const A = (over) => archiveNeeded({ version: '0.6.0', from: '0.5.0', usableText: '{"routes":[]}', archives: [], seen: '0.5.0', ...over });
  out.archive = {
    returning: A({}),
    noMarker: A({ seen: null, from: '0.2.4 or earlier' }),
    downgrade: A({ seen: '9.9.9', from: '9.9.9' }),
    alreadyShownHere: A({ seen: '0.6.0', from: '0.6.0' }),
    alreadyArchived: A({ archives: [{ kind: 'update', from: '0.5.0', to: '0.6.0' }] }),
    backFromNewer: A({ seen: '9.9.9', from: '9.9.9', archives: [{ kind: 'update', from: '0.5.0', to: '0.6.0' }] }),
    olderArchiveOnly: A({ archives: [{ kind: 'update', from: '0.4.0', to: '0.5.0' }] }),
    rescueDoesNotCount: A({ archives: [{ kind: 'rescue', to: null }] }),
    rescueThisVersion: A({ archives: [{ kind: 'rescue', to: null, during: '0.6.0' }] }),
    rescueOlderVersion: A({ archives: [{ kind: 'rescue', to: null, during: '0.5.0' }] }),
    rescueThisVersionBackFromNewer: A({ seen: '9.9.9', from: '9.9.9', archives: [{ kind: 'rescue', to: null, during: '0.6.0' }] }),
    nothingUsable: A({ usableText: null }),
  };
  out.untouched = all() === before;
  return out;
});
const none = { full: null, more: null, mark: false };
same('the note: already shown for this version, nothing', rules.seenThis, none);
same('the note: a first run marks and shows nothing', rules.firstRun, { full: null, more: null, mark: true });
same('the note: a first open by share link marks too', rules.firstRunByLink, { full: null, more: null, mark: true });
same('the note: a troubled load waits, marker left alone', rules.trouble, none);
same('the note: trouble ahead of a link still waits', rules.troubleAndLink, none);
same('the note: opened by a share link waits', rules.link, none);
same('the note: a downgrade shows nothing', rules.downgrade, none);
same('the note: a stale list shows nothing and does not mark', rules.staleList, none);
same('the note: no list at all shows nothing', rules.noList, none);
same('the note: every must entry in full, the newest others fill to three', rules.allUnseen, { full: ['0.6.0', '0.5.0', '0.2.5'], more: 2, mark: true });
same('the note: a marker not in the list counts as nothing seen', rules.unknownMarker, rules.allUnseen);
same('the note: only what came after the marker', rules.fromListed, { full: ['0.6.0', '0.5.0'], more: 0, mark: true });
same('the note: must entries beyond three are all in full', rules.mustBeyondThree, { full: ['0.6.0', '0.4.0', '0.3.0', '0.2.5'], more: 1, mark: true });
same('the note: 0.10.0 comes after 0.9.0', rules.tenAfterNine, { full: ['0.10.0'], more: 0, mark: true });
same('the note: 0.10.0 already seen is not shown again', rules.nineIsNotNewer, none);
same('the note: a 0.10.0 marker is newer than 0.9.0', rules.tenIsNewerThanNine, none);
same('the archive: taken for a returning leader, no marker, a downgrade, and a step back from a newer build; not twice, not after this version ran here, not without a usable plan', rules.archive, {
  returning: true, noMarker: true, downgrade: true, alreadyShownHere: false, alreadyArchived: false, backFromNewer: true,
  olderArchiveOnly: true, rescueDoesNotCount: true, rescueThisVersion: false, rescueOlderVersion: true, rescueThisVersionBackFromNewer: true, nothingUsable: false });
check('deciding stores nothing: localStorage byte for byte the same', rules.untouched);

check('the update note\'s Store cases log no console errors', unErrors.length === 0, unErrors.join(' | '));
await pcNote.close();

// --- opening after an update: the archive first, the note last ---
// Every case sets up this browser as an older version would have left it,
// then opens the app. The version is read from the page, never written here.
// Written the way no build writes it (keys reordered, spaced out, fields
// this build does not know), so a boot that rewrote the plan, or an archive
// that tidied it, would show as a different string.
const upPlan = `{
  "routes": [ { "name": "1", "id": "r1", "carId": "c1", "driver": "Returning Leader" } ],
  "cars": [ { "reg": "UP11111", "id": "c1", "extra": "kept" } ],
  "date": "2099-09-29",   "schemaVersion": 4,
  "labels": [], "positions": [], "drivers": [], "driverGroups": [], "templates": [],
  "extra": "kept as written"
}`;
const otherPlan = JSON.stringify({ schemaVersion: 4, date: '2026-09-01', labels: [], positions: [], cars: [], routes: [{ id: 'x', name: 'From the file' }] });
// A real file in this origin's private file system, linked the way Choose
// save file links one, so start-up finds it without a stand-in.
const linkOpfs = (pg, text) => pg.evaluate(async (text) => {
  const dir = await navigator.storage.getDirectory();
  const h = await dir.getFileHandle('car-coordinator.json', { create: true });
  const w = await h.createWritable(); await w.write(text); await w.close();
  await new Promise((res, rej) => {
    const r = indexedDB.open('carcoord', 1);
    r.onupgradeneeded = () => { try { r.result.createObjectStore('kv'); } catch { /* there */ } };
    r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put(h, 'fileHandle'); tx.oncomplete = () => { r.result.close(); res(); }; tx.onerror = () => rej(tx.error); };
    r.onerror = () => rej(r.error);
  });
}, text);
const opfsText = (pg) => pg.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('car-coordinator.json')).getFile()).text());
// Playwright 1.63's Chromium 153, the headless shell CI runs and the full
// build alike, takes the whole browser down when a page reads back a file
// handle it stored in IndexedDB. That is the very step start-up takes with a
// linked save file. Chrome 154 does not. So a throwaway browser is asked
// first, and where it dies the cases that link a real file are skipped, and
// say so, rather than ending the suite. They run again by themselves once the
// build is fixed.
const storedHandlesWork = await (async () => {
  const probe = await chromium.launch(EXECUTABLE ? { executablePath: EXECUTABLE } : {});
  try {
    const pg = await probe.newPage();
    await pg.goto(`${base}recover.html`, { waitUntil: 'networkidle' });
    await linkOpfs(pg, '{}');
    await pg.reload({ waitUntil: 'networkidle' });
    return await pg.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('carcoord', 1);
      r.onsuccess = () => {
        const q = r.result.transaction('kv').objectStore('kv').get('fileHandle');
        q.onsuccess = () => res(!!q.result && q.result.name === 'car-coordinator.json');
        q.onerror = () => res(false);
      };
      r.onerror = () => res(false);
    }));
  } catch {
    return false;
  } finally {
    await probe.close().catch(() => {});
  }
})();
const skipped = [];
const skip = (name) => {
  console.log(' skip  ' + name + ' — this browser crashes reading back a stored file handle');
  skipped.push(name);
};
const leaveAs = (pg, items) => pg.evaluate((items) => { localStorage.clear(); for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v); }, items);
const opened = (pg) => pg.evaluate(() => ({
  notes: document.querySelectorAll('#notices .notice.update').length,
  last: !!document.querySelector('#notices .notice:last-child.update'),
  text: document.querySelector('#notices .notice.update')?.innerText.replace(/\s+/g, ' ') || '',
  // The note's own sentences, without the entries listed under them.
  say: document.querySelector('#notices .notice.update .say')?.firstChild.textContent || '',
  archives: Store.archives().map((a) => ({ kind: a.kind, from: a.from, to: a.to, sameAsSaved: a.text === localStorage.getItem('carcoord:v1') })),
  marker: localStorage.getItem('carcoord:pref:seenUpdate'),
  saved: localStorage.getItem('carcoord:v1'),
}));
const newContext = async (setup, options = {}) => {
  const ctx = await browser.newContext(options);
  if (setup) await setup(ctx);
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  pg.on('pageerror', (e) => errs.push(String(e)));
  await pg.goto(base, { waitUntil: 'networkidle' });
  return { ctx, pg, errs };
};

// A picker stub where the browser has none (some headless builds), so the
// sentence that depends on it reads the same everywhere; the context below
// without one covers the other sentence.
const upA = await newContext((ctx) => ctx.addInitScript(() => {
  if (typeof window.showSaveFilePicker !== 'function') window.showSaveFilePicker = async () => { throw new Error('not in this test'); };
  // Every key written to storage from the moment the page starts, in order.
  const set = Storage.prototype.setItem;
  window.__writes = [];
  Storage.prototype.setItem = function (k, v) { window.__writes.push(String(k)); return set.call(this, k, v); };
}));
const up = upA.pg;
const V = await up.evaluate(() => APP_VERSION);
const listed = await up.evaluate(() => UPDATES.map((u) => u.version));
// What a browser that has seen none of them gets in full, by the rules in
// updates.js: every must entry, and the newest others up to three.
const inFull = await up.evaluate(() => {
  const must = UPDATES.filter((u) => u.must === true);
  const fill = UPDATES.filter((u) => u.must !== true).slice(0, Math.max(0, 3 - must.length));
  return UPDATES.filter((u) => must.includes(u) || fill.includes(u)).map((u) => u.version);
});

// A returning leader: a plan saved by an older version, and no marker.
await leaveAs(up, { 'carcoord:v1': upPlan });
await up.reload({ waitUntil: 'networkidle' });
const back = await opened(up);
const bootWrites = await up.evaluate(() => window.__writes.filter((k) => k.startsWith('carcoord:')));
check('the archive is the first thing written at boot, ahead of the backup and the marker, and the plan is never written',
  bootWrites[0] === 'carcoord:archives' && bootWrites.includes('carcoord:backups') && bootWrites.includes('carcoord:pref:seenUpdate')
  && !bootWrites.includes('carcoord:v1'), bootWrites.join(', '));
check('a returning leader gets exactly one update note, last on the page', back.notes === 1 && back.last, JSON.stringify(back).slice(0, 300));
check(`and it shows ${inFull.join(', ')} in full`,
  inFull.length >= 2 && inFull.every((v) => back.text.includes(`What's new in ${v}:`))
  && listed.filter((v) => !inFull.includes(v)).every((v) => !back.text.includes(`What's new in ${v}:`))
  && back.text.includes('What it affects:') && back.text.includes('Your data:'), back.text.slice(0, 400));
check('and says the plan and setup were copied into Archives first', back.text.includes('copied unchanged into Archives on the Data tab'));
check('and, with no file linked, offers Choose save file', back.text.includes('use Choose save file… on the Data tab'));
same('one update archive, byte for byte the saved plan, from before this version', back.archives, [{ kind: 'update', from: '0.2.4 or earlier', to: V, sameAsSaved: true }]);
check('the marker is set, and the saved plan is byte for byte as it was', back.marker === V && back.saved === upPlan);

// Nothing on the second open, nor on a first run, nor after a first run's
// first change: nothing from before an update to tell anyone about.
await up.reload({ waitUntil: 'networkidle' });
const again = await opened(up);
check('a second open: no note, no new archive', again.notes === 0 && again.archives.length === 1, JSON.stringify(again).slice(0, 200));
await leaveAs(up, {});
await up.reload({ waitUntil: 'networkidle' });
const first = await opened(up);
check('a first run: no note, no archive, marker written', first.notes === 0 && first.archives.length === 0 && first.marker === V, JSON.stringify(first).slice(0, 200));
await up.evaluate(() => { state.routes[0].driver = 'Typed on day one'; save(); });
await up.reload({ waitUntil: 'networkidle' });
const firstThen = await opened(up);
check('a first run, one change and a reload: still no note, no archive', firstThen.notes === 0 && firstThen.archives.length === 0, JSON.stringify(firstThen).slice(0, 200));

// A downgrade: an older build about to rewrite newer data keeps a copy.
await leaveAs(up, { 'carcoord:v1': upPlan, 'carcoord:pref:seenUpdate': '9.9.9' });
await up.reload({ waitUntil: 'networkidle' });
const down = await opened(up);
check('a downgrade: no note, but an archive, and the marker left alone',
  down.notes === 0 && down.archives.length === 1 && down.archives[0].to === V && down.marker === '9.9.9', JSON.stringify(down).slice(0, 200));
// Back to this version from a newer build, having run this version before:
// the copy from that first update is for a different step, and this one
// needs its own.
const newerThanV = V.split('.').map((x, i) => (i === 1 ? Number(x) + 1 : i === 2 ? 0 : Number(x))).join('.');
await leaveAs(up, { 'carcoord:v1': upPlan, 'carcoord:pref:seenUpdate': newerThanV,
  'carcoord:archives': JSON.stringify([{ kind: 'update', from: '0.2.4 or earlier', to: V, t: '2026-09-01T06:00:00.000Z', text: '{"routes":[],"cars":[]}' }]) });
await up.reload({ waitUntil: 'networkidle' });
const stepBack = await opened(up);
same(`back to ${V} from ${newerThanV}: a new archive of that step, beside the first update's`,
  stepBack.archives.map((a) => [a.from, a.to, a.sameAsSaved]), [[newerThanV, V, true], ['0.2.4 or earlier', V, false]]);
await up.reload({ waitUntil: 'networkidle' });
check('and a reload takes no third', (await opened(up)).archives.length === 2);
// A rescue this version took long ago, before the browser moved on to a
// newer build, is not a copy of this step back.
await leaveAs(up, { 'carcoord:v1': upPlan, 'carcoord:pref:seenUpdate': newerThanV,
  'carcoord:archives': JSON.stringify([{ kind: 'rescue', from: null, to: null, during: V, t: '2026-09-01T06:00:00.000Z', text: '{old' }]) });
await up.reload({ waitUntil: 'networkidle' });
same(`back to ${V} from ${newerThanV} with an old ${V} rescue kept: the step is still archived`,
  (await opened(up)).archives.map((a) => [a.kind, a.from, a.to, a.sameAsSaved]), [['update', newerThanV, V, true], ['rescue', null, null, false]]);

// Held loads wait for the next clean open, and leave the marker alone.
await leaveAs(up, { 'carcoord:v1': '{not json at all' });
await up.reload({ waitUntil: 'networkidle' });
const corrupt = await opened(up);
same('an unreadable save: a rescue only, no note, no marker',
  { notes: corrupt.notes, kinds: corrupt.archives.map((a) => a.kind), marker: corrupt.marker }, { notes: 0, kinds: ['rescue'], marker: null });
await up.evaluate(() => { state.routes[0].driver = 'Typed after the loss'; save(); });
await up.reload({ waitUntil: 'networkidle' });
const afterLoss = await opened(up);
check('once it is overwritten and the page reloaded, the note comes', afterLoss.notes === 1 && afterLoss.marker === V, JSON.stringify(afterLoss).slice(0, 200));
same('and it copies nothing typed since the loss, pointing at the rescue instead', {
  kinds: afterLoss.archives.map((a) => a.kind),
  during: await up.evaluate(() => Store.archives().map((a) => a.during)),
  rescueSaid: afterLoss.say.includes('What this browser had saved before could not be read; it is kept unchanged in Archives on the Data tab.'),
  copiedSaid: afterLoss.say.includes('copied unchanged'),
}, { kinds: ['rescue'], during: [V], rescueSaid: true, copiedSaid: false });
// Saved text that is valid JSON but not a plan is held the same way.
for (const odd of ['[]', 'null', '42']) {
  await leaveAs(up, { 'carcoord:v1': odd });
  await up.reload({ waitUntil: 'networkidle' });
  const held = await opened(up);
  same(`a save of ${odd}: one warning, no update note, no marker, and a rescue of ${odd}`, {
    warns: await up.locator('#notices .notice.warn').count(), notes: held.notes, marker: held.marker,
    rescued: await up.evaluate(() => Store.archives().map((a) => [a.kind, a.text])),
  }, { warns: 1, notes: 0, marker: null, rescued: [['rescue', odd]] });
}
const newer = JSON.stringify({ schemaVersion: 99, date: '2026-09-29', cars: [], positions: [], labels: [], routes: [{ id: 'r1', name: 'Newer' }] });
await leaveAs(up, { 'carcoord:v1': newer });
await up.reload({ waitUntil: 'networkidle' });
const fromNewer = await opened(up);
same('a save from a newer version: an archive, no note, no marker',
  { notes: fromNewer.notes, archives: fromNewer.archives, marker: fromNewer.marker }, { notes: 0, archives: [{ kind: 'update', from: '0.2.4 or earlier', to: V, sameAsSaved: true }], marker: null });

// A share link: the dialog it opens has the screen, and the note waits.
const shareCode = await up.evaluate(async () => Share.encode(state, 'day'));
await leaveAs(up, { 'carcoord:v1': upPlan });
await up.goto('about:blank');
await up.goto(`${base}#d=${shareCode}`, { waitUntil: 'networkidle' });
await up.waitForSelector('#shareDlg[open]', { timeout: 5000 }).catch(() => {});
const byLink = await opened(up);
check('a returning browser opened by a share link: the dialog opens, no note, no marker, but the archive',
  (await up.locator('#shareDlg[open]').count()) === 1 && byLink.notes === 0 && byLink.marker === null && byLink.archives.length === 1, JSON.stringify(byLink).slice(0, 200));
await up.click('[data-act="share-cancel"]');
await leaveAs(up, {});
await up.goto('about:blank');
await up.goto(`${base}#d=${shareCode}`, { waitUntil: 'networkidle' });
await up.waitForSelector('#shareDlg[open]', { timeout: 5000 }).catch(() => {});
const firstByLink = await opened(up);
check('a first open by a share link marks, shows no note, and opens the dialog',
  (await up.locator('#shareDlg[open]').count()) === 1 && firstByLink.notes === 0 && firstByLink.marker === V && firstByLink.archives.length === 0, JSON.stringify(firstByLink).slice(0, 200));
await up.click('[data-act="share-cancel"]');

// The save-file sentence, linked: written to, and held.
if (storedHandlesWork) {
  await leaveAs(up, { 'carcoord:v1': upPlan });
  await linkOpfs(up, upPlan);
  await up.reload({ waitUntil: 'networkidle' });
  const linked = await opened(up);
  check('with a save file linked and allowed, the note says changes are written to it',
    linked.notes === 1 && linked.text.includes('Changes are also written to your save file, car-coordinator.json.'), linked.text.slice(0, 400));
  await leaveAs(up, { 'carcoord:v1': upPlan, 'carcoord:pref:fileNeedsCheck': '1' });
  await linkOpfs(up, otherPlan);
  await up.reload({ waitUntil: 'networkidle' });
  await up.waitForFunction(() => Store.file.hold && Store.file.hold.kind !== 'checking', null, { timeout: 4000 }).catch(() => {});
  const held = await opened(up);
  check('while a save-file hold is up, the note leaves the save file out, and the hold is said',
    held.notes === 1 && !/save file|Export on the Data tab/.test(held.say)
    && (await up.locator('#notices').innerText()).includes('Saving to car-coordinator.json is paused'), held.say);
  check('and nothing was written to the file', (await opfsText(up)) === otherPlan);
} else {
  skip('the update note with a save file linked, and while it is held');
}
check('opening after an update logs no console errors', upA.errs.length === 0, upA.errs.join(' | '));
await upA.ctx.close();

// No file picker (Firefox, Safari): the note says Export instead.
const noPicker = await newContext((ctx) => ctx.addInitScript(() => { delete window.showSaveFilePicker; }));
await leaveAs(noPicker.pg, { 'carcoord:v1': upPlan });
await noPicker.pg.reload({ waitUntil: 'networkidle' });
const plain = await opened(noPicker.pg);
check('with no file picker, the note says Export', plain.text.includes('To keep a copy outside this browser, use Export on the Data tab.'), plain.text.slice(0, 400));
check('no console errors without a picker', noPicker.errs.length === 0, noPicker.errs.join(' | '));
await noPicker.ctx.close();

// The Windows app: no save-file sentence until the owner has checked it there.
const inTauri = await newContext((ctx) => ctx.addInitScript(() => { window.__TAURI__ = {}; }));
await leaveAs(inTauri.pg, { 'carcoord:v1': upPlan });
await inTauri.pg.reload({ waitUntil: 'networkidle' });
const exe = await opened(inTauri.pg);
check('in the Windows app, the note leaves the save file out', exe.notes === 1 && !/save file|Export on the Data tab/.test(exe.say), exe.say);
await inTauri.ctx.close();

// Storage full: the copy is not made, and the note says so.
const fullUp = await newContext();
fullUp.pg.removeAllListeners('console');
fullUp.pg.on('console', (m) => m.type() === 'error' && !m.text().includes('localStorage save failed') && fullUp.errs.push(m.text()));
// Bigger than the last kilobyte the fill can leave, so the copy cannot fit.
const bigPlan = JSON.stringify({ ...JSON.parse(upPlan), cars: [{ id: 'c1', reg: 'UP11111', note: 'n'.repeat(4096) }] });
const filledUp = await fullUp.pg.evaluate((plan) => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', plan);
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  return chunks;
}, bigPlan);
await fullUp.pg.reload({ waitUntil: 'networkidle' });
const noRoom = await opened(fullUp.pg);
check('with storage full, no archive, and the note says storage is full, last, under the backup warning',
  filledUp > 0 && noRoom.archives.length === 0 && noRoom.last
  && (await fullUp.pg.locator('#notices').innerText()).includes('Could not take a backup before "Start of day"') && noRoom.say.includes('No copy could be put in Archives, because this browser\'s storage is full. Use Export on the Data tab to keep one.'),
  `${JSON.stringify(noRoom.archives)} ${noRoom.say}`);
check('and the saved plan is untouched', noRoom.saved === bigPlan);
check('no console errors when storage is full', fullUp.errs.length === 0, fullUp.errs.join(' | '));
await fullUp.ctx.close();

// An update copy that only fits once an older one makes room: the note says so.
const roomUp = await newContext();
roomUp.pg.removeAllListeners('console');
roomUp.pg.on('console', (m) => m.type() === 'error' && !m.text().includes('localStorage save failed') && roomUp.errs.push(m.text()));
await roomUp.pg.evaluate((plan) => {
  localStorage.clear();
  localStorage.setItem('carcoord:v1', plan);
  localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'update', from: '0.0.1', to: '0.0.2', t: '2026-09-01T00:00:00.000Z', text: 'u'.repeat(200 * 1024) }]));
  try { for (let c = 0; c < 2000; c++) localStorage.setItem(`fill:${c}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
}, bigPlan);
await roomUp.pg.reload({ waitUntil: 'networkidle' });
const madeRoomNote = await opened(roomUp.pg);
check('an update copy that makes room says so in the note',
  madeRoomNote.say.includes('copied unchanged into Archives') && madeRoomNote.say.includes('To make room, 1 older copy in Archives was removed.')
  && JSON.stringify(madeRoomNote.archives.map((a) => a.to)) === JSON.stringify([V]), `${JSON.stringify(madeRoomNote.archives)} ${madeRoomNote.say}`);
check('no console errors when a copy makes room', roomUp.errs.length === 0, roomUp.errs.join(' | '));
await roomUp.ctx.close();

// Isolation: the archive step failing must not switch off 0.2.5's protection.
if (storedHandlesWork) {
  const broken = await newContext((ctx) => ctx.route('**/store.js*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: `${await res.text()}\nStore.archive = () => { throw new Error('archive broke'); };\n` });
  }));
  await leaveAs(broken.pg, { 'carcoord:v1': upPlan, 'carcoord:pref:fileNeedsCheck': '1' });
  await linkOpfs(broken.pg, otherPlan);
  await broken.pg.reload({ waitUntil: 'networkidle' });
  await broken.pg.waitForFunction(() => Store.file.hold && Store.file.hold.kind !== 'checking', null, { timeout: 4000 }).catch(() => {});
  check('with the archive step broken, the save-file hold is still raised at start-up',
    (await broken.pg.evaluate(() => Store.file.hold && Store.file.hold.kind)) === 'differs'
    && (await broken.pg.locator('#notices').innerText()).includes('Saving to car-coordinator.json is paused'));
  await broken.pg.evaluate(async () => { state.routes[0].driver = 'Typed after start-up'; save(); await Store.flush(); });
  check('and nothing is written to the file', (await opfsText(broken.pg)) === otherPlan);
  const brokenNote = await opened(broken.pg);
  check('and the note claims no copy it did not make', brokenNote.notes === 1 && !/Archives|save file/.test(brokenNote.say), brokenNote.say);
  check('no console errors with the archive step broken', broken.errs.length === 0, broken.errs.join(' | '));
  await broken.ctx.close();
} else {
  skip('the save-file hold with the archive step broken');
}

// The same for the note's own step: it failing must stop nothing after it.
if (storedHandlesWork) {
  const noteBroke = await newContext((ctx) => ctx.route('**/store.js*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: `${await res.text()}\nStore.loadTrouble = () => { throw new Error('note step broke'); };\n` });
  }));
  await leaveAs(noteBroke.pg, { 'carcoord:v1': upPlan, 'carcoord:pref:fileNeedsCheck': '1' });
  await linkOpfs(noteBroke.pg, otherPlan);
  await noteBroke.pg.reload({ waitUntil: 'networkidle' });
  await noteBroke.pg.waitForFunction(() => Store.file.hold && Store.file.hold.kind !== 'checking', null, { timeout: 4000 }).catch(() => {});
  check('with the note step broken, the save-file hold is still raised and drawn',
    (await noteBroke.pg.evaluate(() => Store.file.hold && Store.file.hold.kind)) === 'differs'
    && (await noteBroke.pg.locator('#notices').innerText()).includes('Saving to car-coordinator.json is paused')
    && (await noteBroke.pg.locator('#tab-plan tbody tr [data-field="driver"]').first().inputValue()) === 'Returning Leader');
  await noteBroke.pg.evaluate(async () => { state.routes[0].driver = 'Typed after start-up'; save(); await Store.flush(); });
  check('and nothing is written to the file, no note is shown and nothing is marked',
    (await opfsText(noteBroke.pg)) === otherPlan && (await opened(noteBroke.pg)).notes === 0
    && (await noteBroke.pg.evaluate(() => localStorage.getItem('carcoord:pref:seenUpdate'))) === null);
  const brokeCode = await noteBroke.pg.evaluate(async () => Share.encode(state, 'day'));
  await leaveAs(noteBroke.pg, { 'carcoord:v1': upPlan });
  await noteBroke.pg.goto('about:blank');
  await noteBroke.pg.goto(`${base}#d=${brokeCode}`, { waitUntil: 'networkidle' });
  await noteBroke.pg.waitForSelector('#shareDlg[open]', { timeout: 5000 }).catch(() => {});
  check('and a share link still opens its dialog', (await noteBroke.pg.locator('#shareDlg[open]').count()) === 1);
  check('no page errors with the note step broken', noteBroke.errs.length === 0, noteBroke.errs.join(' | '));
  await noteBroke.ctx.close();
} else {
  skip('the save-file hold with the note step broken');
}

// Missing pieces, as after a deploy with some files still cached: no release
// notes, and a store.js without archives or prefs.
const partial = await newContext(async (ctx) => {
  await ctx.route('**/updates.js*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
  await ctx.route('**/store.js*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: `${await res.text()}\ndelete Store.archive; delete Store.archives; delete Store.pref; delete Store.setPref;\n` });
  });
});
await leaveAs(partial.pg, { 'carcoord:v1': upPlan });
await partial.pg.reload({ waitUntil: 'networkidle' });
check('with pieces missing, the plan is still drawn', (await partial.pg.locator('#tab-plan tbody tr [data-field="driver"]').first().inputValue()) === 'Returning Leader');
await partial.pg.click('[data-act="tab"][data-tab="data"]');
check('and the Data tab opens', await partial.pg.locator('#tab-data h2').isVisible());
check('and nothing is logged as an error', partial.errs.length === 0, partial.errs.join(' | '));
check('and localStorage holds no archive and no marker', await partial.pg.evaluate(() =>
  localStorage.getItem('carcoord:archives') === null && localStorage.getItem('carcoord:pref:seenUpdate') === null));
await partial.ctx.close();

// --- What's new and Archives on the Data tab ---
const dataUp = await newContext();
const dt = dataUp.pg;
const beforePlan = upPlan;   // what the leader had before the update
const sincePlan = JSON.stringify({ schemaVersion: 4, date: PLAN_DAY, labels: [], positions: [], cars: [], drivers: [], driverGroups: [], templates: [],
  routes: [{ id: 'rb', name: 'Changed since' }] });
const tA = '2026-09-29T06:00:00.000Z', tR = '2026-09-28T06:00:00.000Z';
const archivesAB = (to) => JSON.stringify([
  { kind: 'update', from: '0.2.4 or earlier', to, t: tA, text: beforePlan },
  { kind: 'rescue', from: null, to: null, t: tR, text: '{"routes":[{"name":"half' },
]);
await leaveAs(dt, { 'carcoord:v1': sincePlan, 'carcoord:archives': archivesAB(V), 'carcoord:pref:seenUpdate': V });
await dt.reload({ waitUntil: 'networkidle' });
await dt.click('[data-act="tab"][data-tab="data"]');
same('What\'s new and Archives sit above Backups, which is still the last card',
  (await dt.locator('#tab-data .card h3').allInnerTexts()).map((s) => s.replace(/\s*ⓘ$/, '')),
  ['Auto-save to a file', 'This browser', 'Send this list to another PC', 'Load a list someone sent you', 'Shared plan', 'Your own copy', 'What\'s new', 'Archives', 'Backups']);
check('This browser links to the recovery page', (await dt.locator('#tab-data .card', { hasText: 'This browser' }).locator('a[href="recover.html"]').count()) === 1);
check('and the tab\'s one table is Backups\'', await dt.evaluate(() =>
  document.querySelectorAll('#tab-data table').length === 1 && !!document.querySelector('#tab-data .card:last-child table')));
const news = await dt.locator('#tab-data .card.whatsnew').innerText();
const newest = await dt.evaluate(() => UPDATES[0]);
check('What\'s new names the running version and the newest entry\'s four parts',
  news.includes(`You are running version ${V}.`) && [newest.title, newest.changed, newest.affects, newest.data].every((x) => news.includes(x)), news.slice(0, 300));
const archRows = dt.locator('#tab-data .arch-row');
const updRow = archRows.filter({ hasText: `Before ${V}` });
const rescueRow = archRows.filter({ hasText: 'Could not be read' });
// Its plan reads as a Restore would load it: from before the weekday
// templates, so with the five empty ones.
check('an update row says what it holds before anything is replaced',
  (await updRow.innerText()).includes(`Before ${V} (from 0.2.4 or earlier)`) && (await updRow.innerText()).includes('1 route, 1 car, 0 drivers, 5 templates, dated 29/09/2099'),
  await updRow.innerText());
check('a rescue row offers Download only',
  (await rescueRow.locator('[data-act="archive-download"]').count()) === 1 && (await rescueRow.locator('[data-act="archive-restore"]').count()) === 0);

// Arming a Backups row and then pressing an Archives row restores nothing.
const routeNames = () => dt.evaluate(() => state.routes.map((r) => r.name));
const dtBackupCount = () => dt.evaluate(() => Store.backups().length);
const nBackups = await dtBackupCount();
await dt.locator('#tab-data .card:last-child [data-act="restore"]').first().click();
await updRow.locator('[data-act="archive-restore"]').click();
check('arming a Backups row, then pressing Restore on an archive, restores nothing',
  JSON.stringify(await routeNames()) === '["Changed since"]' && (await dtBackupCount()) === nBackups
  && (await updRow.locator('[data-act="archive-restore"]').innerText()) === 'Sure?');
await dt.waitForTimeout(3100);   // let the arming lapse

// Restore: two clicks, a backup of the screen first, then the old plan back.
await dt.evaluate(() => { state.routes[0].driver = 'Typed today'; save(); render(); });
await updRow.locator('[data-act="archive-restore"]').click();
check('one click on Restore changes nothing', JSON.stringify(await routeNames()) === '["Changed since"]');
await updRow.locator('[data-act="archive-restore"]').click();
const restored = await dt.evaluate(() => ({ routes: state.routes.map((r) => r.name), saved: JSON.parse(localStorage.getItem('carcoord:v1')).routes.map((r) => r.name),
  backup: Store.backups()[0] && { label: Store.backups()[0].label, drivers: JSON.parse(Store.backups()[0].json).routes.map((r) => r.driver) } }));
same('the second click puts the archived plan back, after backing up the screen', restored,
  { routes: ['1'], saved: ['1'], backup: { label: `Restoring the copy from before ${V}`, drivers: ['Typed today'] } });

// Download is the archive's text byte for byte, and imports to the same plan.
const [archFile] = await Promise.all([dt.waitForEvent('download'), updRow.locator('[data-act="archive-download"]').click()]);
const archText = await readFile(await archFile.path(), 'utf8');
check('Download is the archive byte for byte, named for the version', archText === beforePlan && archFile.suggestedFilename() === `car-coordinator-before-${V}.json`, archFile.suggestedFilename());
await dt.evaluate(() => { state.routes[0].name = 'Changed again'; save(); render(); });
await dt.setInputFiles('#importFile', { name: archFile.suggestedFilename(), mimeType: 'application/json', buffer: Buffer.from(archText) });
await dt.waitForFunction(() => state.routes[0].name !== 'Changed again', null, { timeout: 3000 }).catch(() => {});
check('and it imports to the same plan', await dt.evaluate((t) => JSON.stringify(state) === JSON.stringify(Store.parseImport(t, defaults).state), archText));
const [rescueFile] = await Promise.all([dt.waitForEvent('download'), rescueRow.locator('[data-act="archive-download"]').click()]);
check('a rescue downloads byte for byte, named for its day',
  (await readFile(await rescueFile.path(), 'utf8')) === '{"routes":[{"name":"half' && rescueFile.suggestedFilename() === 'car-coordinator-unreadable-2026-09-28.json', rescueFile.suggestedFilename());

// An update archive that is not a plan offers no Restore.
await dt.evaluate(() => { localStorage.setItem('carcoord:archives', JSON.stringify([{ kind: 'update', from: 'x', to: 'not-a-plan', t: '2026-09-27T06:00:00.000Z', text: '[]' }])); render(); });
const notPlanRow = archRows.filter({ hasText: 'Before not-a-plan' });
check('an update archive holding [] says it could not be read, and offers no Restore',
  (await notPlanRow.innerText()).includes('Could not be read') && (await notPlanRow.locator('[data-act="archive-restore"]').count()) === 0
  && (await notPlanRow.locator('[data-act="archive-download"]').count()) === 1);

// With no room for the backup, Restore does nothing, and says why.
await dt.evaluate(({ a, b }) => { localStorage.setItem('carcoord:archives', a); state = Store.parseImport(b, defaults).state; save(); render(); }, { a: archivesAB(V), b: sincePlan });
const filledRestore = await dt.evaluate(() => {
  // No older backups to make way either: the one that could not be taken
  // has nothing to trim.
  localStorage.removeItem('carcoord:backups');
  let chunks = 0;
  try { for (; chunks < 2000; chunks++) localStorage.setItem(`fill:${chunks}`, 'x'.repeat(64 * 1024)); } catch { /* full */ }
  try { for (let i = 0; i < 4000; i++) localStorage.setItem(`grain:${i}`, 'x'.repeat(1024)); } catch { /* full */ }
  // Then crumbs, down to one character: what a 1 KB grain leaves over can
  // still hold a small plan's backup, and whether it does moved with the plan's size.
  for (const n of [256, 64, 16, 4, 1]) { try { for (let i = 0; i < 100000; i++) localStorage.setItem(`crumb:${n}:${i}`, 'x'.repeat(n)); } catch { /* full */ } }
  return chunks;
});
await updRow.locator('[data-act="archive-restore"]').click();
await updRow.locator('[data-act="archive-restore"]').click();
check('with no room for the backup first, Restore changes nothing and says why',
  filledRestore > 0 && JSON.stringify(await routeNames()) === '["Changed since"]'
  && (await dt.locator('#notices').innerText()).includes(`Could not take a backup before "Restoring the copy from before ${V}"`),
  await dt.locator('#notices').innerText());
await dt.evaluate(() => {
  for (let i = 0; i < 2000; i++) localStorage.removeItem(`fill:${i}`);
  for (let i = 0; i < 4000; i++) localStorage.removeItem(`grain:${i}`);
  for (const k of Object.keys(localStorage)) if (k.startsWith('crumb:')) localStorage.removeItem(k);
});
check('the Data tab\'s new cards log no console errors', dataUp.errs.length === 0, dataUp.errs.join(' | '));
await dataUp.ctx.close();

// --- the recovery page: works when the app does not, and only reads ---
// Somewhere far from UTC, so a time shown in UTC would show.
const rc = await newContext(null, { timezoneId: 'Pacific/Auckland', locale: 'en-GB' });
const recoverStore = {
  'carcoord:v1': JSON.stringify({ schemaVersion: 4, date: '2026-09-29', cars: [{ id: 'c1', reg: 'ÆØÅ 12345', note: 'Bremsene — sjekk' }], routes: [{ id: 'r1', name: '1' }] }),
  'carcoord:backups': JSON.stringify([{ t: '2026-09-29T05:00:00.000Z', label: 'Start of day', json: '{"routes":[{"name":"b1"}],"cars":[]}' }]),
  'carcoord:archives': JSON.stringify([{ kind: 'update', from: '0.2.4 or earlier', to: '0.3.0', t: '2026-09-29T04:00:00.000Z', text: '{"routes":[{"name":"a1"}],  "cars":[]}' },
    { kind: 'rescue', from: null, to: null, t: '2026-09-28T04:00:00.000Z', text: '{not json' }]),
  'carcoord:pref:seenUpdate': '0.3.0',
};
await leaveAs(rc.pg, recoverStore);
const storeBefore = await rc.pg.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]))));
await rc.pg.goto(`${base}recover.html`, { waitUntil: 'networkidle' });
same('the recovery page lists the plan, archives and backups first', (await rc.pg.locator('#list [data-key]').evaluateAll((bs) => bs.map((b) => b.dataset.key))).slice(0, 3),
  ['carcoord:v1', 'carcoord:archives', 'carcoord:backups']);
const fetched = {};
for (const key of Object.keys(recoverStore)) {
  const [dl] = await Promise.all([rc.pg.waitForEvent('download'), rc.pg.click(`#list [data-key="${key}"]`)]);
  fetched[key] = await readFile(await dl.path(), 'utf8');
}
check('and downloads each byte for byte', Object.keys(recoverStore).every((k) => fetched[k] === recoverStore[k]),
  Object.keys(recoverStore).filter((k) => fetched[k] !== recoverStore[k]).join(', '));
const [oneArchive] = await Promise.all([rc.pg.waitForEvent('download'), rc.pg.locator('#list li', { hasText: 'Before 0.3.0' }).locator('button').click()]);
check('an archive on its own downloads as the plan it holds, ready to import',
  (await readFile(await oneArchive.path(), 'utf8')) === '{"routes":[{"name":"a1"}],  "cars":[]}' && oneArchive.suggestedFilename() === 'car-coordinator-before-0.3.0.json', oneArchive.suggestedFilename());
same('times on the recovery page are this computer\'s own, with the date', await rc.pg.locator('#list li').allInnerTexts(), [
  'Download Before 0.3.0 (from 0.2.4 or earlier), kept 29/09/2026, 17:00',
  'Download Could not be read, kept 28/09/2026, 17:00',
  'Download Start of day, 29/09/2026, 18:00',
]);
check('and opening it changed nothing stored', (await rc.pg.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]))))) === storeBefore);
check('the recovery page logs no console errors', rc.errs.length === 0, rc.errs.join(' | '));
await rc.ctx.close();

// An app.js that will not run: the page is not left blank, and the way out works.
const dead = await newContext(async (ctx) => {
  await ctx.route('**/app.js*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'throw new Error("app.js broken on purpose");' }));
});
await leaveAs(dead.pg, recoverStore);
await dead.pg.reload({ waitUntil: 'networkidle' });
check('with app.js broken, the page still shows the line to the recovery page', await dead.pg.locator('#notices .boot-line a[href="recover.html"]').isVisible());
dead.errs.length = 0;   // the broken app.js was meant to fail
await dead.pg.click('#notices .boot-line a');
await dead.pg.waitForLoadState('networkidle');
check('and it leads to the recovery page, which still lists the plan',
  dead.pg.url().endsWith('/recover.html') && (await dead.pg.locator('#list [data-key="carcoord:v1"]').count()) === 1, dead.pg.url());
check('which logs no console errors', dead.errs.length === 0, dead.errs.join(' | '));
await dead.ctx.close();

// --- schema v5: the Show on printout tick, and a QR fixed off ---
// A v4 plan converts in memory. carcoord:v1 keeps its old text, byte for byte,
// until the leader's first real change, and only then is written, now as v6
// (the driver tags' schema, so its move-over is part of the change too).
const sameShape = (a, b) => {
  const sort = (v) => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(a)) === JSON.stringify(sort(b));
};
const v4Plan = {
  schemaVersion: 4, date: PLAN_DAY, qrOnSheet: true,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a' }, { id: 'L2', name: 'No fuel card', color: '#1565c0' }],
  cars: [{ id: 'c1', reg: 'VF11111', labelId: 'L1', note: 'Brakes' }, { id: 'c2', reg: 'VF22222', labelId: '', note: '' }],
  positions: [{ id: 'p1', name: 'Spot 1', multi: false, labelId: '', note: '' }],
  drivers: [{ id: 'd1', name: 'Ana', available: true, labelId: 'L2', note: '' }], driverGroups: [], templates: [],
  routes: [{ id: 'r1', name: '1', driver: 'Ana', carId: 'c2', positionId: 'p1', round: '1', highlight: false, gapBefore: false }],
};
const v4Text = JSON.stringify(v4Plan);
const sv = await newContext();
const s5 = sv.pg;
const loaded5 = async () => s5.evaluate(() => ({
  schemaVersion: state.schemaVersion, qrOnSheet: state.qrOnSheet,
  ticks: state.labels.map((l) => l.onSheet),
  saved: localStorage.getItem('carcoord:v1'),
  repairs: [...document.querySelectorAll('#notices .notice')].filter((n) => n.innerText.includes('Repaired')).length,
}));

// (a) a v4 save loads unticked, with the QR off, and is not written at boot.
await leaveAs(s5, { 'carcoord:v1': v4Text });
const beforeLoad = await s5.evaluate(() => localStorage.getItem('carcoord:v1'));
await s5.reload({ waitUntil: 'networkidle' });
const a5 = await loaded5();
check('(a) a v4 save loads with every label unticked', a5.ticks.length === 2 && a5.ticks.every((t) => t === false), JSON.stringify(a5.ticks));
check('(a) with the QR off and schemaVersion 7', a5.qrOnSheet === false && a5.schemaVersion === 7, JSON.stringify(a5).slice(0, 120));
check('(a) and no repair notice', a5.repairs === 0);
check('(a) carcoord:v1 is byte for byte the v4 text across the load', beforeLoad === v4Text && a5.saved === v4Text);

// (b) one real change writes v6: every label unticked, the QR off, Ana's
// label moved over to a driver tag, the rest as it was.
await s5.click('[data-act="tab"][data-tab="plan"]');
await s5.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').fill('Bea');
const b5 = JSON.parse(await s5.evaluate(() => localStorage.getItem('carcoord:v1')));
const want5 = JSON.parse(v4Text);
want5.schemaVersion = 7; want5.qrOnSheet = false;
for (const l of want5.labels) l.onSheet = false;
want5.routes[0].driver = 'Bea';
// Schema 7: the plan's date moves onto its routes, every car is a van, and
// Spot 1 starts ticked No lift trucks.
for (const r of want5.routes) r.date = want5.date;
delete want5.date;
for (const c of want5.cars) c.type = 'van';
for (const p of want5.positions) p.noLift = p.name === 'Spot 1';
want5.driverTags = [['No fuel card', '#1565c0'], ['Sick', '#c62828'], ['Holiday', '#1565c0'], ['Vacation', '#00897b'], ['Course', '#6a1b9a'], ['Special situation', '#ef6c00']]
  .map(([name, color]) => ({ name, color }));
want5.drivers[0].tagId = 'No fuel card';
delete want5.drivers[0].labelId;
// And 0.13.0's empty Monday to Friday, with the mark that they were added.
want5.templates = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((name, i) => ({ id: `tpl-weekday-${i + 1}`, name, weekday: '', routes: [] }));
want5.weekdayTemplates = true;
// Driver tags by name: their ids are the build's own business.
const tagsByName = (plan) => {
  const p = JSON.parse(JSON.stringify(plan));
  const names = new Map(p.driverTags.map((t) => [t.id, t.name]));
  for (const d of p.drivers) if (d.tagId) d.tagId = names.get(d.tagId);
  p.driverTags = p.driverTags.map(({ name, color }) => ({ name, color }));
  return p;
};
check('(b) after one change the saved plan is v7, and otherwise the input plus that change', sameShape(tagsByName(b5), want5), JSON.stringify(b5).slice(0, 300));

// (c) a saved plan with a ticked label keeps the tick through a reload, an Export and a re-Import.
const ticked = JSON.parse(JSON.stringify(b5));
ticked.labels[0].onSheet = true;
await leaveAs(s5, { 'carcoord:v1': JSON.stringify(ticked) });
await s5.reload({ waitUntil: 'networkidle' });
check('(c) a ticked label is still ticked after a reload', JSON.stringify((await loaded5()).ticks) === '[true,false]');
await s5.click('[data-act="tab"][data-tab="data"]');
const [dl5] = await Promise.all([s5.waitForEvent('download'), s5.click('[data-act="export"]')]);
const out5 = JSON.parse(await readFile(await dl5.path(), 'utf8'));
check('(c) the Export carries the tick', out5.schemaVersion === 7 && out5.labels[0].onSheet === true && out5.labels[1].onSheet === false && out5.qrOnSheet === false);
await s5.evaluate(() => localStorage.clear());
await s5.reload({ waitUntil: 'networkidle' });
await s5.click('[data-act="tab"][data-tab="data"]');
await s5.setInputFiles('#importFile', { name: 'v5.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(out5)) });
await s5.waitForFunction(() => state.labels.length === 2);
const c5 = await loaded5();
check('(c) and a re-Import brings it back, into the saved plan too',
  JSON.stringify(c5.ticks) === '[true,false]' && JSON.parse(c5.saved).labels[0].onSheet === true, JSON.stringify(c5.ticks));

// (d) restoring a v4 backup turns the tick off.
await s5.evaluate((json) => {
  const list = JSON.parse(localStorage.getItem('carcoord:backups') || '[]');
  list.unshift({ t: new Date().toISOString(), label: 'A v4 copy', json });
  localStorage.setItem('carcoord:backups', JSON.stringify(list));
}, v4Text);
await s5.reload({ waitUntil: 'networkidle' });
await s5.click('[data-act="tab"][data-tab="data"]');
// The backup's Restore by its key (its time and place among equal times),
// as the Data tab draws it.
const at4 = await s5.evaluate(() => Store.backups().findIndex((b) => b.label === 'A v4 copy'));
const key4 = await s5.evaluate((i) => backupKeys(Store.backups())[i], at4);
await s5.click(`[data-act="restore"][data-id="${key4}"]`);
await s5.click(`[data-act="restore"][data-id="${key4}"]`);
const d5 = await loaded5();
check('(d) restoring a v4 backup turns the tick off', at4 >= 0 && JSON.stringify(d5.ticks) === '[false,false]' && JSON.parse(d5.saved).schemaVersion === 7, `${at4} ${JSON.stringify(d5.ticks)}`);

// (e) every way a label is made gives onSheet: false, written out.
await s5.evaluate(() => localStorage.clear());
await s5.reload({ waitUntil: 'networkidle' });
check('(e) a first run starts every label unticked', await s5.evaluate(() => state.labels.length === 3 && state.labels.every((l) => l.onSheet === false)));
check('(e) and with the QR off', await s5.evaluate(() => state.qrOnSheet === false));
await s5.click('[data-act="tab"][data-tab="labels"]');
await s5.fill('#newLabel', 'Spare key');
await s5.click('[data-act="add-label"]');
check('(e) Add label makes it unticked', await s5.evaluate(() => state.labels.find((l) => l.name === 'Spare key')?.onSheet === false));
check('(e) and the first run\'s first save keeps the QR off', await s5.evaluate(() => JSON.parse(localStorage.getItem('carcoord:v1')).qrOnSheet === false));
await s5.click('[data-act="tab"][data-tab="cars"]');
await s5.fill('#newCar', 'VE11111');
await s5.click('#tab-cars [data-act="add-car"]');
await s5.click('[data-act="tab"][data-tab="plan"]');
await s5.locator('#tab-plan [data-panel="cars"] li').first().locator('[data-act="tag"]').click();
await s5.fill('#newTagName', 'Flat tyre');
await s5.click('[data-act="add-tag"]');
check('(e) Add tag makes it unticked', await s5.evaluate(() => state.labels.find((l) => l.name === 'Flat tyre')?.onSheet === false));
const e5 = await s5.evaluate(async () => {
  const from = JSON.parse(JSON.stringify(state));
  from.labels.push({ id: 'far', name: 'From afar', color: '#2e7d32', onSheet: true });
  const { share, error } = await Share.decode(await Share.encode(from, 'all'));
  if (error) return { error };
  const { state: next } = Share.apply(state, share, { mode: 'all', addMissing: true });
  return { onSheet: next.labels.find((l) => l.name === 'From afar')?.onSheet };
});
check('(e) an everything code that brings a new label makes it unticked', e5.onSheet === false, JSON.stringify(e5));

// (f) the tick never travels in a share code, and never changes on arrival.
const sameCodes = await s5.evaluate(async () => {
  const all = (on) => { const s = JSON.parse(JSON.stringify(state)); s.labels.forEach((l) => { l.onSheet = on; }); return s; };
  const out = {};
  for (const mode of ['day', 'all']) out[mode] = (await Share.encode(all(true), mode)) === (await Share.encode(all(false), mode));
  return out;
});
check('(f) a share code is the same with every label ticked and with none', sameCodes.day && sameCodes.all, JSON.stringify(sameCodes));
const f5 = await s5.evaluate(async () => {
  const from = JSON.parse(JSON.stringify(state));
  from.labels.forEach((l) => { l.onSheet = true; });
  const { share } = await Share.decode(await Share.encode(from, 'all'));
  const here = JSON.parse(JSON.stringify(state));
  const w = here.labels.find((l) => l.name === 'Workshop');
  w.onSheet = true;
  const src = JSON.parse(JSON.stringify(here));
  src.labels.forEach((l) => { l.onSheet = false; });
  src.labels.find((l) => l.name === 'Workshop').color = '#123456';
  const { share: coloured } = await Share.decode(await Share.encode(src, 'all'));
  const { state: next } = Share.apply(here, coloured, { mode: 'all', addMissing: true });
  const after = next.labels.find((l) => l.name === 'Workshop');
  return { rows: share.l.map((r) => r.length), after, was: w };
});
check('(f) every label row in an everything code is [name, colour]', f5.rows.length >= 3 && f5.rows.every((n) => n === 2), JSON.stringify(f5.rows));
check('(f) a code naming a ticked label keeps it ticked and changes only its colour',
  f5.after.onSheet === true && f5.after.color === '#123456' && f5.after.id === f5.was.id && f5.after.name === f5.was.name, JSON.stringify(f5.after));
check('the schema v5 cases log no console errors', sv.errs.length === 0, sv.errs.join(' | '));
await sv.ctx.close();

// --- the printed sheet is paper, whatever the screen's theme ---
// White paper, black type and pink marked rows, under a dark computer and
// under Dark picked here, in print and in Print preview. The page around the
// preview follows the theme; nothing on the sheet does.
const paperCtx = await browser.newContext({ colorScheme: 'light' });
const pp = await paperCtx.newPage();
const ppErrors = [];
pp.on('console', (m) => m.type() === 'error' && ppErrors.push(m.text()));
pp.on('pageerror', (e) => ppErrors.push(String(e)));
await pp.goto(base, { waitUntil: 'networkidle' });
await pp.evaluate(() => localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 5, date: nextWorkingDay(), qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a', onSheet: true }],
  cars: [{ id: 'c1', reg: 'PA11111', labelId: '' }, { id: 'c2', reg: 'PA22222', labelId: 'L1', note: 'Brakes' }, { id: 'c3', reg: 'PA33333', labelId: '' }],
  positions: [{ id: 'p1', name: 'Spot 1' }],
  routes: [
    { id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p1', round: '1', highlight: true },
    { id: 'r2', name: '2', driver: 'Bo', carId: '', positionId: '', gapBefore: true },
    { id: 'r3', name: 'HAU 1', driver: 'Cai', carId: '', positionId: '', highlight: true },
  ],
})));
await pp.reload({ waitUntil: 'networkidle' });
await pp.click('[data-act="tab"][data-tab="preview"]');
const paperLook = (withPage) => pp.evaluate((withPage) => {
  const props = ['color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'outline-color', 'box-shadow', 'text-decoration-color'];
  const out = [];
  const walk = (el, path) => {
    const cs = getComputedStyle(el);
    out.push(`${path} ${props.map((p) => cs.getPropertyValue(p)).join(' | ')}`);
    [...el.children].forEach((c, i) => walk(c, `${path}>${c.tagName.toLowerCase()}:${i}`));
  };
  walk(document.querySelector('#sheet'), '#sheet');
  if (withPage) out.push(`html ${getComputedStyle(document.documentElement).backgroundColor}`, `body ${getComputedStyle(document.body).backgroundColor}`);
  return out;
}, withPage);
const inkTokens = () => pp.evaluate(() => ['--ink', '--panel', '--field', '--concrete'].map((t) => `${t}: ${getComputedStyle(document.documentElement).getPropertyValue(t).trim()}`));
const lookAs = async ({ media, colorScheme, theme }) => {
  await pp.emulateMedia({ media, colorScheme });
  await pp.evaluate((t) => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }, theme || null);
};
const firstDiff = (a, b) => { const i = a.findIndex((x, n) => x !== b[n]); return i < 0 ? '' : `${a[i]}  ≠  ${b[i]}`; };
await lookAs({ media: 'screen', colorScheme: 'light' });
const lightTokens = await inkTokens();
const lightPreview = await paperLook(false);
await lookAs({ media: 'print', colorScheme: 'light' });
const lightPrint = await paperLook(true);
check('the paper test has marked rows to look at', (await pp.locator('#sheet tr.hl').count()) === 2 && lightPrint.length > 20);
for (const [name, how] of [['a dark computer', { colorScheme: 'dark' }], ['Dark picked here', { colorScheme: 'light', theme: 'dark' }]]) {
  await lookAs({ media: 'print', ...how });
  const printed = await paperLook(true);
  check(`printed under ${name}, the sheet and the page behind it are as in light`, printed.join('\n') === lightPrint.join('\n'), firstDiff(printed, lightPrint));
  const tokens = await inkTokens();
  check(`printed under ${name}, the screen's colours are their light values`, tokens.join() === lightTokens.join(), tokens.join(', '));
  await lookAs({ media: 'screen', ...how });
  const previewed = await paperLook(false);
  check(`in Print preview under ${name}, the sheet is as in light`, previewed.join('\n') === lightPreview.join('\n'), firstDiff(previewed, lightPreview));
}
await lookAs({ media: 'screen', colorScheme: 'dark', theme: 'dark' });
const darkPdf = await pp.pdf({ format: 'A4', printBackground: true });
check('a PDF printed while dark is not empty', darkPdf.length > 5000, `${darkPdf.length} bytes`);
check('the paper cases log no console errors', ppErrors.length === 0, ppErrors.join(' | '));
await paperCtx.close();

// --- dark: the two dark lists agree, and everything on them can be read ---
// The same dark tokens whether the computer asks for dark or Dark is picked
// here, and Light picked here under a dark computer is plain light.
const tokenNames = [...(await readFile('docs/style.css', 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '')
  .match(/:root\s*\{([^}]*)\}/)[1].matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]);
const darkCtx = await browser.newContext({ colorScheme: 'light' });
const dk = await darkCtx.newPage();
const dkErrors = [];
dk.on('console', (m) => m.type() === 'error' && dkErrors.push(m.text()));
dk.on('pageerror', (e) => dkErrors.push(String(e)));
await dk.goto(base, { waitUntil: 'networkidle' });
const themeAs = async (colorScheme, theme) => {
  await dk.emulateMedia({ media: 'screen', colorScheme });
  await dk.evaluate((t) => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }, theme || null);
};
const tokensNow = () => dk.evaluate((names) => names.map((n) => `${n}: ${getComputedStyle(document.documentElement).getPropertyValue(n).trim()}`), tokenNames);
await themeAs('light'); const plainLight = await tokensNow();
await themeAs('dark'); const darkComputer = await tokensNow();
await themeAs('light', 'dark'); const darkPicked = await tokensNow();
await themeAs('dark', 'light'); const lightPicked = await tokensNow();
const tokenDiff = (a, b) => a.filter((x, i) => x !== b[i]).slice(0, 3).join(', ');
check('the two dark lists give the same tokens', tokenNames.length > 30 && darkComputer.join() === darkPicked.join(), tokenDiff(darkComputer, darkPicked));
check('and dark is not light', darkComputer.join() !== plainLight.join());
check('Light picked under a dark computer is plain light', lightPicked.join() === plainLight.join(), tokenDiff(lightPicked, plainLight));

// A plan with every state the lists below name: a car on two routes, a pink
// row, a driver away, a crew for today (lit), a template, a label, and the
// update note with an info and a warning line beside it.
// Dated the next working day, so nothing moves, with a crew for its weekday.
const [dkDay, todayName] = await dk.evaluate(() => { const d = nextWorkingDay(); return [d, WEEKDAYS[parseDay(d).getDay()]]; });
await dk.evaluate((crew) => { localStorage.clear(); localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 5, date: crew[1], qrOnSheet: false,
  labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a', onSheet: true }],
  cars: [{ id: 'c1', reg: 'DK11111', labelId: 'L1', note: '' }, { id: 'c2', reg: 'DK22222', labelId: '', note: '' }, { id: 'c3', reg: 'DK33333', labelId: '', note: '' }],
  positions: [{ id: 'p1', name: 'Spot 1', multi: false, labelId: '', note: '' }],
  drivers: [{ id: 'd1', name: 'Ana', available: true }, { id: 'd2', name: 'Bo', available: true }, { id: 'd3', name: 'Cai', available: false }],
  driverGroups: [{ id: 'g1', name: crew[0], driverIds: ['d1', 'd2'] }],
  templates: [{ id: 't1', name: 'Monday', weekday: '', routes: [{ name: '1', driver: 'Ana', carId: 'c2', positionId: 'p1', round: '1', highlight: false, gapBefore: false }] }],
  routes: [
    { id: 'r1', name: '1', driver: 'Ana', carId: 'c2', positionId: 'p1', round: '1', highlight: true, gapBefore: false },
    { id: 'r2', name: '2', driver: 'Bo', carId: 'c2', positionId: '', round: '', highlight: false, gapBefore: false },
    { id: 'r3', name: '3', driver: 'Cai', carId: 'c1', positionId: '', round: '', highlight: false, gapBefore: false },
  ],
})); }, [todayName, dkDay]);
await themeAs('light');
await dk.reload({ waitUntil: 'networkidle' });
await dk.evaluate(() => { note('info', 'An information line.'); note('warn', 'A warning line.'); render(); });
await dk.click('#planWeek .week-col[aria-current="date"] [data-act="apply-group"]');   // the plan's day's crew, lit
check("the dark cases have their states: the update note, the plan's day lit, a clash",
  (await dk.locator('#notices .notice.update').count()) === 1 && (await dk.locator('#planWeek .week-col[aria-current="date"] .week-load.lit').count()) === 1
  && (await dk.locator('#tab-plan tbody tr.warn').count()) >= 2);

// Colours on screen, as a reader sees them: a colour with transparency is
// laid over what is behind it, and what is behind is the nearest background.
const readable = (list) => dk.evaluate((list) => {
  const parse = (c) => {
    let m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?/.exec(c);
    if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
    m = /color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)(?:\s*\/\s*([\d.]+))?/.exec(c);
    return m ? [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]] : null;
  };
  const over = (fg, bg) => fg[3] >= 1 ? fg : [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  const behind = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
    }
    return layers.reduceRight((acc, c) => over(c, acc), [255, 255, 255, 1]);
  };
  const lum = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  return list.map(([name, sel, prop, min, pseudo]) => {
    const el = document.querySelector(sel);
    if (!el) return { name, missing: true };
    const cs = getComputedStyle(el, pseudo || null);
    const raw = prop === 'box-shadow' ? cs.boxShadow : cs.getPropertyValue(prop);
    const bg = prop === 'background-color' ? behind(el.parentElement) : behind(el);
    const fg = over(parse(raw) || [0, 0, 0, 0], bg);
    return { name, got: Math.round(ratio(fg, bg) * 100) / 100, min };
  });
}, list);
const TEXT = 4.5, MARK = 3;
const pairs = [
  ['page text', 'main', 'color', TEXT],
  ['a hint', '.hint', 'color', TEXT],
  ['a table heading', '#tab-plan .grid th', 'color', TEXT],
  ['a route field', '#tab-plan tbody tr:nth-child(2) [data-field="driver"]', 'color', TEXT],
  ['a pink row', '#tab-plan .grid tr.hl td', 'color', TEXT],
  ['the warning box', '#tab-plan .problems', 'color', TEXT],
  ['the rail count', '.rail-count', 'color', TEXT],
  ['a route badge', '.rail-list .assign.yes', 'color', TEXT],
  ['an away driver', '.rail-row.away', 'color', TEXT],
  ['a rail button', '.rail-list .btn:not(.on)', 'color', TEXT],
  ['a tab', '.tabs button:not(.active)', 'color', TEXT],
  ['the tab in use', '.tabs button.active', 'color', TEXT],
  ['the way to Breadify', '.sibling', 'color', TEXT],
  ['the print button', 'button.primary', 'color', TEXT],
  ['a button', '#tab-plan tbody .btn:not(.on)', 'color', TEXT],
  ['Mark, on', '#tab-plan tbody .btn.on', 'color', TEXT],
  ['a crew member, in', '#tab-drivers .chip.member.on', 'color', TEXT],
  ['a label, off', '#tab-cars .chip:not(.on)', 'color', TEXT],
  ['Not assigned', '#tab-cars .assign.none', 'color', TEXT],
  ['an information line', '#notices .notice:not(.warn):not(.update) .say', 'color', TEXT],
  ['a warning line', '#notices .notice.warn .say', 'color', TEXT],
  ['the update note', '#notices .notice.update .say', 'color', TEXT],
  ["the update note's headings", '#notices .notice.update .say b', 'color', TEXT],
  ["the update note's ✕", '#notices .notice.update .btn', 'color', TEXT],
  ['a template button', '.tpl .btn:not(.primary-ish)', 'color', TEXT],
  ['a Data tab button', '#tab-data .card .btn', 'color', TEXT],
  ['the share code box', '#shareIn', 'color', TEXT],
  ['a chip in the Drivers panel', '#tab-plan .rail-groups .btn:not(.on)', 'color', TEXT],
  ['the recovery page link', '#tab-data a[href="recover.html"]', 'color', TEXT],
  ['the pressed Colours button', '#tab-data .colour-choice.lit', 'color', TEXT],
  ['a name in the week', '#planWeek .week-col li', 'color', TEXT],
  ["the week's count", '#planWeek .week-count', 'color', TEXT],
  ['a lit Load', '#planWeek .week-load.lit', 'color', TEXT],
  ['a quiet day in the week', '#planWeek .week-col.quiet .week-none', 'color', TEXT],
  ['a spot on the parking map', '#planMap .parking-box .parking-title', 'color', TEXT],
  ['a spot with no position, on the parking map', '#planMap .parking-empty-text', 'color', TEXT],
  ['the entrance on the parking map', '#planMap .parking-entrance', 'color', TEXT],
  ['a clash, striped', '#tab-plan tbody tr.warn td:first-child', 'box-shadow', MARK],
  ['the No tag dot', '#tab-plan .rail-row .dot:not([style])', 'background-color', MARK],
  ['a grip', '.grip', 'color', MARK],
  ["the plan's day in the week", '#planWeek .week-col.plan-day .week-day', 'box-shadow', MARK],
  ['an information edge', '#notices .notice:not(.warn):not(.update)', 'border-left-color', MARK],
  ['a warning edge', '#notices .notice.warn', 'border-left-color', MARK],
  ["the warning box's edge", '#tab-plan .problems', 'border-left-color', MARK],
  ['a status mark', '#tab-data .status', 'color', MARK, '::before'],
];
const pickerPairs = [
  ['the picker heading', '.picker-head', 'color', TEXT],
  ['a choice note', '#picker .pick:not(.on):not(.flag) .pick-note', 'color', TEXT],
  ['a choice with a clash', '#picker .pick.flag:not(.on) .pick-note', 'color', TEXT],
];
const menu = [['a tag choice', '#tagMenu .tag-choice:not(.on)', 'color', TEXT]];
const armedPair = [['an armed button', '#tab-data .btn.armed', 'color', TEXT]];
const judge = (label, got) => {
  const missing = got.filter((g) => g.missing).map((g) => g.name);
  const low = got.filter((g) => !g.missing && g.got < g.min).map((g) => `${g.name} ${g.got}:1`);
  check(`${label}: every pair on the list is there`, !missing.length, missing.join(', '));
  check(`${label}: text reaches 4.5:1 and marks 3:1`, !low.length, low.join(', '));
};
// The picker on route 2's car, which is also on route 1; the tag menu on a
// tagged car; an archive's Restore pressed once.
const openPicker = async () => {
  await dk.click('[data-act="tab"][data-tab="plan"]');
  await dk.locator('#tab-plan tbody tr').nth(1).locator('[data-field="carId"]').click();
  await dk.waitForSelector('#picker:not([hidden]) .pick.on');
};
const openMenu = async () => {
  await dk.click('[data-act="tab"][data-tab="plan"]');
  await dk.click('#tab-plan [data-act="tag"][data-kind="car"][data-id="c1"]');
  await dk.waitForSelector('#tagMenu:not([hidden])');
};
const closeAll = async () => { await dk.keyboard.press('Escape'); await dk.mouse.click(2, 600); };
for (const [label, scheme, theme] of [['dark computer', 'dark'], ['Dark picked here', 'light', 'dark']]) {
  await themeAs(scheme, theme);
  judge(`${label}, the page`, await readable(pairs));
  await openPicker(); judge(`${label}, the picker`, await readable(pickerPairs)); await closeAll();
  await openMenu(); judge(`${label}, the tag menu`, await readable(menu)); await closeAll();
  await dk.click('[data-act="tab"][data-tab="data"]');
  await dk.click('[data-act="archive-restore"]');
  judge(`${label}, an armed button`, await readable(armedPair));
  await dk.waitForFunction(() => !document.querySelector('.btn.armed'), null, { timeout: 6000 });
  await dk.click('[data-act="tab"][data-tab="plan"]');
  await dk.waitForTimeout(50);
  // In dark, no field or button is left white.
  const white = await dk.evaluate(() => [...document.querySelectorAll('input, select, textarea, .btn')]
    .filter((el) => el.getClientRects().length && /^rgba?\(255, 255, 255(, 1)?\)$/.test(getComputedStyle(el).backgroundColor))
    .map((el) => el.outerHTML.slice(0, 60)));
  check(`${label}: no field or button is white`, !white.length, white.slice(0, 3).join(' | '));
}

// Everything drawn on hi-vis or marker pink reads the same in both themes,
// and reads: the picker's picked choice, a tag choice, today's crew lit, the
// tab in use, Mark.
const brightWalk = () => dk.evaluate(() => {
  const FILLS = ['rgb(255, 212, 0)', 'rgb(255, 143, 194)'];
  const parse = (c) => (/rgba?\(([\d.]+), ([\d.]+), ([\d.]+)/.exec(c) || []).slice(1).map(Number);
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const path = (el) => { const p = []; for (let e = el; e && e !== document.body; e = e.parentElement) p.unshift(`${e.tagName}:${[...(e.parentElement?.children || [])].indexOf(e)}`); return p.join('>'); };
  const out = { looks: {}, low: [] };
  for (const fill of [...document.querySelectorAll('body *')].filter((el) => el.getClientRects().length && FILLS.includes(getComputedStyle(el).backgroundColor))) {
    const bg = parse(getComputedStyle(fill).backgroundColor);
    for (const el of [fill, ...fill.querySelectorAll('*')].filter((e) => e.getClientRects().length)) {
      const cs = getComputedStyle(el);
      out.looks[path(el)] = ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'box-shadow'].map((p) => cs.getPropertyValue(p)).join(' | ');
      const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (text && el !== fill && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)' && !FILLS.includes(cs.backgroundColor)) continue;
      if (text) { const r = ratio(parse(cs.color), bg); if (r < 4.5) out.low.push(`${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}" ${r.toFixed(2)}:1`); }
    }
  }
  return out;
});
const brightIn = async (scheme, theme) => {
  await themeAs(scheme, theme);
  const looks = {}, low = [];
  const take = (w) => { Object.assign(looks, w.looks); low.push(...w.low); };
  await dk.click('[data-act="tab"][data-tab="plan"]');
  take(await brightWalk());
  await openPicker(); take(await brightWalk()); await closeAll();
  await openMenu(); take(await brightWalk()); await closeAll();
  return { looks, low };
};
const brightLight = await brightIn('light');
const brightDark = await brightIn('dark');
const brightPicked = await brightIn('light', 'dark');
check('on hi-vis and pink, all text reads, in light', Object.keys(brightLight.looks).length >= 8 && !brightLight.low.length, `${Object.keys(brightLight.looks).length} drawn; ${brightLight.low.join(', ')}`);
check('on hi-vis and pink, all text reads, in dark', !brightDark.low.length && !brightPicked.low.length, [...brightDark.low, ...brightPicked.low].join(', '));
const brightChanged = Object.keys(brightLight.looks).filter((k) => brightLight.looks[k] !== brightDark.looks[k] || brightLight.looks[k] !== brightPicked.looks[k]);
check('and it looks the same in dark as in light', !brightChanged.length, brightChanged.slice(0, 2).map((k) => `${k}: ${brightLight.looks[k]} / ${brightDark.looks[k]}`).join(' ; '));
check('the dark cases log no console errors', dkErrors.length === 0, dkErrors.join(' | '));
await darkCtx.close();

// --- label colours on a dark screen: lifted to be seen, never changed ---
// The fixture's five colours, black and navy. In dark a chip's border and a
// dot are drawn lifted toward the text colour and reach 3:1 on fields and
// panels; in light, and on hi-vis, they are exactly the colour picked. The
// colour saved, exported and shared is the same whatever the screen shows.
const LABEL_COLOURS = ['#c62828', '#ef6c00', '#6a1b9a', '#1565c0', '#2e7d32', '#000000', '#000080'];
const lcCtx = await browser.newContext({ colorScheme: 'light' });
const lc = await lcCtx.newPage();
const lcErrors = [];
lc.on('console', (m) => m.type() === 'error' && lcErrors.push(m.text()));
lc.on('pageerror', (e) => lcErrors.push(String(e)));
await lc.goto(base, { waitUntil: 'networkidle' });
await lc.evaluate((colours) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', JSON.stringify({
  schemaVersion: 5, date: nextWorkingDay(), qrOnSheet: false,
  labels: colours.map((color, i) => ({ id: `L${i}`, name: `Label ${i}`, color, onSheet: false })),
  cars: colours.map((c, i) => ({ id: `c${i}`, reg: `LC1111${i}`, labelId: `L${i}`, note: '' })),
  positions: [], drivers: [], driverGroups: [], templates: [],
  routes: [{ id: 'r1', name: '1', driver: '', carId: 'c0', positionId: '', round: '', highlight: false, gapBefore: false }],
})); }, LABEL_COLOURS);
await lc.reload({ waitUntil: 'networkidle' });
const lcAs = async (colorScheme) => { await lc.emulateMedia({ media: 'screen', colorScheme }); };
// Per label: the off chip's border and the rail dot's fill, as drawn, and
// the page's field and panel.
const drawn = () => lc.evaluate((colours) => {
  const parse = (c) => {
    let m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?/.exec(c);
    if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
    m = /color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)(?:\s*\/\s*([\d.]+))?/.exec(c);
    return m ? [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]] : null;
  };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const token = (n) => {
    const probe = document.createElement('i'); probe.style.color = `var(${n})`; document.body.append(probe);
    const c = parse(getComputedStyle(probe).color); probe.remove(); return c;
  };
  const field = token('--field'), panel = token('--panel');
  return {
    field, panel,
    labels: colours.map((colour, i) => {
      const chip = document.querySelector(`#tab-cars .chip[data-label="L${i}"]:not(.on)`);
      const dot = document.querySelector(`#tab-plan [data-panel="cars"] .rail-row[data-id="c${i}"] .dot`);
      const edge = dot && parse(getComputedStyle(dot).borderTopColor);
      return { colour, chip: chip && hex(parse(getComputedStyle(chip).borderTopColor)), dot: dot && hex(parse(getComputedStyle(dot).backgroundColor)), edge };
    }),
  };
}, LABEL_COLOURS);
const lum3 = (h) => { const c = typeof h === 'string' ? [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) : h; const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio3 = (a, b) => { const [x, y] = [lum3(a), lum3(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const blend3 = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));

await lcAs('light');
const lightLabels = await drawn();
check('in light, every chip and dot is drawn in exactly the colour picked',
  lightLabels.labels.every((l) => l.chip === l.colour && l.dot === l.colour), JSON.stringify(lightLabels.labels.filter((l) => l.chip !== l.colour || l.dot !== l.colour)));
await lcAs('dark');
const darkLabels = await drawn();
const faint = darkLabels.labels.flatMap((l) => [['chip', l.chip], ['dot', l.dot]]
  .filter(([, c]) => !c || ratio3(c, darkLabels.field) < 3 || ratio3(c, darkLabels.panel) < 3)
  .map(([what, c]) => `${l.colour} ${what} ${c}`));
check('in dark, every chip border and dot reaches 3:1 on fields and panels', !faint.length, faint.join(', '));
const black = darkLabels.labels.find((l) => l.colour === '#000000');
check("in dark, a black label's dot has an edge of 3:1 or more",
  black.edge && ratio3(blend3(black.edge, darkLabels.panel), darkLabels.panel) >= 3, JSON.stringify(black.edge));
// On hi-vis, dots look as they do in light: the tag menu's lit choice.
const litDot = async () => {
  await lc.click('[data-act="tab"][data-tab="plan"]');
  await lc.click('#tab-plan [data-act="tag"][data-kind="car"][data-id="c5"]');
  await lc.waitForSelector('#tagMenu:not([hidden]) .tag-choice.on .dot');
  const got = await lc.evaluate(() => { const d = document.querySelector('#tagMenu .tag-choice.on .dot'); const cs = getComputedStyle(d); return `${cs.backgroundColor} | ${cs.borderTopColor}`; });
  await lc.keyboard.press('Escape');
  await lc.mouse.click(2, 600);
  return got;
};
await lcAs('light'); const litLight = await litDot();
await lcAs('dark'); const litDark = await litDot();
check('on hi-vis, a dot looks the same in dark as in light', litLight === litDark, `${litLight} / ${litDark}`);
// What is saved, exported and shared does not depend on the screen.
const keep = async () => {
  await lc.click('[data-act="tab"][data-tab="data"]');
  const [dl] = await Promise.all([lc.waitForEvent('download'), lc.click('[data-act="export"]')]);
  return {
    saved: await lc.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem('carcoord:v1')).labels)),
    exported: await readFile(await dl.path(), 'utf8'),
    code: await lc.evaluate(() => Share.encode(state, 'all')),
  };
};
await lc.click('[data-act="tab"][data-tab="cars"]');
await lc.locator('#tab-cars .chip[data-label="L1"]').first().click();   // one real change, so the plan is saved
await lcAs('light'); const keptLight = await keep();
await lcAs('dark'); const keptDark = await keep();
check('the saved colours, the Export and the share code are the same made in dark as in light',
  keptLight.saved === keptDark.saved && keptLight.exported === keptDark.exported && keptLight.code === keptDark.code
  && LABEL_COLOURS.every((c) => keptDark.saved.includes(`"color":"${c}"`)));
check('the label colour cases log no console errors', lcErrors.length === 0, lcErrors.join(' | '));
await lcCtx.close();

// --- a stored Light or Dark is on the page before anything is drawn ---
// theme.js runs in <head>, so the attribute is there when the top bar is
// inserted; app.js applies it again for an index.html from before theme.js,
// and follows a change made in another tab. Only light and dark count.
const themeProbe = async ({ scheme, stored, setup }) => {
  const ctx = await browser.newContext({ colorScheme: scheme });
  await ctx.addInitScript(() => {
    window.__themeAtBar = 'no bar seen';
    new MutationObserver((ms, obs) => {
      if (!document.querySelector('header.topbar')) return;
      window.__themeAtBar = document.documentElement.dataset.theme || null;
      obs.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  if (setup) await setup(ctx);
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  pg.on('pageerror', (e) => errs.push(String(e)));
  await pg.goto(base, { waitUntil: 'networkidle' });
  if (stored !== undefined) {
    await pg.evaluate((v) => { try { localStorage.setItem('carcoord:pref:theme', v); } catch { /* refused */ } }, stored);
    await pg.reload({ waitUntil: 'networkidle' });
  }
  const got = await pg.evaluate(() => ({ atBar: window.__themeAtBar, now: document.documentElement.dataset.theme || null }));
  return { ctx, pg, errs, got };
};
for (const [stored, scheme] of [['dark', 'light'], ['light', 'dark']]) {
  const t = await themeProbe({ scheme, stored });
  check(`${stored} kept here, on a ${scheme} computer, is on the page before the top bar`, t.got.atBar === stored && t.got.now === stored, JSON.stringify(t.got));
  check(`and logs no console errors (${stored})`, !t.errs.length, t.errs.join(' | '));
  await t.ctx.close();
}
const garbage = await themeProbe({ scheme: 'dark', stored: 'purple' });
check('a stored value that is not light or dark follows the computer', garbage.got.atBar === null && garbage.got.now === null && !garbage.errs.length, JSON.stringify(garbage.got) + garbage.errs.join(' | '));
await garbage.ctx.close();
const refused = await themeProbe({ scheme: 'dark', stored: 'dark', setup: (ctx) => ctx.addInitScript(() => {
  const get = Storage.prototype.getItem;
  Storage.prototype.getItem = function (k) { if (k === 'carcoord:pref:theme') throw new Error('refused on purpose'); return get.call(this, k); };
}) });
check('a browser that refuses to read the choice follows the computer, quietly', refused.got.now === null && !refused.errs.length, JSON.stringify(refused.got) + refused.errs.join(' | '));
await refused.ctx.close();
// A second tab follows a change made in the first.
const tabs = await themeProbe({ scheme: 'light' });
const other = await tabs.ctx.newPage();
await other.goto(base, { waitUntil: 'networkidle' });
await other.evaluate(() => localStorage.setItem('carcoord:pref:theme', 'dark'));
await tabs.pg.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 }).catch(() => {});
const followedDark = await tabs.pg.evaluate(() => document.documentElement.dataset.theme || null);
await other.evaluate(() => localStorage.removeItem('carcoord:pref:theme'));
await tabs.pg.waitForFunction(() => !document.documentElement.dataset.theme, null, { timeout: 3000 }).catch(() => {});
const followedBack = await tabs.pg.evaluate(() => document.documentElement.dataset.theme || null);
check('another tab follows a change of colours, both ways', followedDark === 'dark' && followedBack === null, `${followedDark} then ${followedBack}`);
check('and logs no console errors', !tabs.errs.length, tabs.errs.join(' | '));
await tabs.ctx.close();
// An index.html cached from before theme.js: app.js applies the choice itself.
const noThemeJs = await themeProbe({ scheme: 'light', stored: 'dark', setup: (ctx) => ctx.route(/\/(index\.html)?(\?.*)?$/, async (route) => {
  const res = await route.fetch();
  route.fulfill({ response: res, body: (await res.text()).replace(/\s*<script src="theme\.js[^"]*"><\/script>/, '') });
}) });
check('without theme.js, app.js still applies Dark', noThemeJs.got.now === 'dark'
  && (await noThemeJs.pg.evaluate(() => ![...document.scripts].some((s) => /theme\.js/.test(s.src)))), JSON.stringify(noThemeJs.got));
check('and logs no console errors (no theme.js)', !noThemeJs.errs.length, noThemeJs.errs.join(' | '));
await noThemeJs.ctx.close();

// --- the Colours switch: this browser's choice, and never a save ---
// Three buttons in the This browser card. Each press sets the page's colours
// at once; Light and Dark are kept as a pref, Follow the computer removes it.
// Nothing about the plan is written: not on a lost plan, not to a linked
// file, not on a plain profile.
const swCtx = await browser.newContext({ colorScheme: 'light' });
const sw = await swCtx.newPage();
const swErrors = [];
sw.on('console', (m) => m.type() === 'error' && swErrors.push(m.text()));
sw.on('pageerror', (e) => swErrors.push(String(e)));
await sw.goto(base, { waitUntil: 'networkidle' });
const swState = () => sw.evaluate(() => ({
  attr: document.documentElement.dataset.theme || null,
  pref: localStorage.getItem('carcoord:pref:theme'),
  pressed: document.querySelector('#tab-data [data-act="theme"][aria-pressed="true"]')?.dataset.colours || null,
}));
const press = async (colours, keyboard) => {
  const sel = `#tab-data [data-act="theme"][data-colours="${colours}"]`;
  if (keyboard) { await sw.focus(sel); await sw.keyboard.press('Enter'); } else await sw.click(sel);
};
check('a plain open writes no colour choice', await sw.evaluate(() => localStorage.getItem('carcoord:pref:theme') === null));
await sw.click('[data-act="tab"][data-tab="data"]');
check('the Colours row has three buttons, Follow the computer pressed',
  (await sw.locator('#tab-data [data-act="theme"]').count()) === 3 && (await swState()).pressed === 'follow');
await press('dark');
const swDark = await swState();
check('Dark sets the page dark and keeps the choice', swDark.attr === 'dark' && swDark.pref === 'dark' && swDark.pressed === 'dark', JSON.stringify(swDark));
await press('light');
const swLight = await swState();
check('Light sets it light and keeps that', swLight.attr === 'light' && swLight.pref === 'light' && swLight.pressed === 'light', JSON.stringify(swLight));
await sw.reload({ waitUntil: 'networkidle' });
await sw.click('[data-act="tab"][data-tab="data"]');
const swReload = await swState();
check('a reload keeps the choice', swReload.attr === 'light' && swReload.pressed === 'light', JSON.stringify(swReload));
await press('follow', true);
const swFollow = await swState();
check('Follow the computer removes it', swFollow.attr === null && swFollow.pref === null && swFollow.pressed === 'follow', JSON.stringify(swFollow));
check('and a key press leaves the focus on the pressed button',
  await sw.evaluate(() => document.activeElement?.matches('[data-act="theme"][data-colours="follow"]')));
// Another tab follows, pressed button and all.
const sw2 = await swCtx.newPage();
await sw2.goto(base, { waitUntil: 'networkidle' });
await sw2.click('[data-act="tab"][data-tab="data"]');
await press('dark');
await sw2.waitForFunction(() => document.querySelector('#tab-data [data-act="theme"][aria-pressed="true"]')?.dataset.colours === 'dark', null, { timeout: 3000 }).catch(() => {});
check('another tab follows, its pressed button too', await sw2.evaluate(() => document.documentElement.dataset.theme === 'dark'
  && document.querySelector('#tab-data [data-act="theme"][aria-pressed="true"]')?.dataset.colours === 'dark'));
await sw2.close();
await press('follow');

// Never saves, on a plan this browser could not read.
await sw.evaluate(() => localStorage.setItem('carcoord:v1', '{not json at all'));
await sw.reload({ waitUntil: 'networkidle' });
await sw.click('[data-act="tab"][data-tab="data"]');
for (const keyboard of [false, true]) for (const c of ['follow', 'light', 'dark']) await press(c, keyboard);
check('pressing every colour, by mouse and by key, leaves an unreadable plan exactly as it was',
  await sw.evaluate(() => localStorage.getItem('carcoord:v1') === '{not json at all'));
await press('follow');

// Never saves, with a linked save file allowed to write.
await sw.evaluate(() => localStorage.clear());
await sw.reload({ waitUntil: 'networkidle' });
await sw.evaluate((t) => localStorage.setItem('carcoord:v1', t), devPlan);
await sw.reload({ waitUntil: 'networkidle' });
await linkStandIn(sw, devPlan, { perm: 'granted' });
await sw.evaluate(() => { window.__saves = 0; const save = Store.save; Store.save = (...a) => { window.__saves++; return save(...a); }; });
const keptBefore = await sw.evaluate(() => ({ v1: localStorage.getItem('carcoord:v1'), backups: localStorage.getItem('carcoord:backups') }));
await sw.click('[data-act="tab"][data-tab="data"]');
for (const keyboard of [false, true]) for (const c of ['dark', 'light', 'follow']) await press(c, keyboard);
await sw.evaluate(() => Store.flush());
const swWrites = await sw.evaluate(() => ({ disk: window.__disk.writes, saves: window.__saves, v1: localStorage.getItem('carcoord:v1'), backups: localStorage.getItem('carcoord:backups') }));
check('with a linked file, no press writes the file or calls a save', swWrites.disk === 0 && swWrites.saves === 0, JSON.stringify({ disk: swWrites.disk, saves: swWrites.saves }));
check('and the saved plan and Backups are byte for byte as they were', swWrites.v1 === keptBefore.v1 && swWrites.backups === keptBefore.backups);
// Export and share codes carry no colours.
await press('dark');
const [swDl] = await Promise.all([sw.waitForEvent('download'), sw.click('[data-act="export"]')]);
const swExport = await readFile(await swDl.path(), 'utf8');
const swCodes = await sw.evaluate(async () => [await Share.encode(state, 'day'), await Share.encode(state, 'all')]);
await press('follow');
const swCodesFollow = await sw.evaluate(async () => [await Share.encode(state, 'day'), await Share.encode(state, 'all')]);
check('an Export made in dark carries no colours', !/theme|colours/i.test(swExport));
check('and share codes are the same whatever the colours', swCodes.join() === swCodesFollow.join());
// A browser that will not keep the choice: it still applies, and says so.
await sw.evaluate(() => {
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) { if (k === 'carcoord:pref:theme') throw new Error('refused on purpose'); return set.call(this, k, v); };
});
await press('dark');
check("a browser that refuses to keep it still turns dark, and says it couldn't keep it",
  (await sw.evaluate(() => document.documentElement.dataset.theme)) === 'dark'
  && (await sw.locator('#tab-data', { hasText: "couldn't keep the choice" }).count()) === 1);
// Pack 1's layout: no table in the card, Backups last, no sideways scroll.
check('the This browser card has no table, and Backups is still the last card',
  await sw.evaluate(() => {
    const card = [...document.querySelectorAll('#tab-data .card')].find((c) => c.querySelector('[data-act="theme"]'));
    return card && !card.querySelector('table') && /Backups/.test(document.querySelector('#tab-data .card:last-child h3')?.textContent || '');
  }));
await sw.setViewportSize({ width: 390, height: 844 });
check('the Data tab fits a phone screen with the switch', await sw.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
check('the Colours switch logs no console errors', swErrors.length === 0, swErrors.join(' | '));
await swCtx.close();

// --- the calendar: plans are for the next working day, on the local calendar ---
// A context of its own in Oslo, where the clocks change, and every instant is
// written with its Oslo offset. The shared page never gets a frozen clock: it
// would give every backup the same time.
const calCtx = await browser.newContext({ timezoneId: 'Europe/Oslo' });
const calErrors = [];
const calOpen = async (instant, items = null, { install = false } = {}) => {
  const pg = await calCtx.newPage();
  pg.on('console', (m) => m.type() === 'error' && calErrors.push(m.text()));
  pg.on('pageerror', (e) => calErrors.push(String(e)));
  if (install) await pg.clock.install({ time: new Date(instant) });
  else await pg.clock.setFixedTime(new Date(instant));
  await pg.goto(base, { waitUntil: 'networkidle' });
  if (items) {
    // '@V' stands for this build's version, which only the page knows.
    await pg.evaluate((items) => { localStorage.clear(); for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v === '@V' ? APP_VERSION : v); }, items);
    await pg.reload({ waitUntil: 'networkidle' });
  }
  // The clock was set before start() ran: today() is the instant's Oslo day.
  const want = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant));
  const got = await pg.evaluate(() => today());
  check(`the calendar page's clock reads ${want}`, got === want, got);
  return pg;
};
const plan4 = (date, extra = {}) => JSON.stringify({
  schemaVersion: 5, date, qrOnSheet: false, labels: [], cars: [], positions: [], drivers: [], driverGroups: [], templates: [],
  routes: [{ id: 'r1', name: '1', driver: 'Ana', carId: '', positionId: '', round: '', highlight: false, gapBefore: false }],
  ...extra,
});

// Item 1: the helper at every calendar edge, and the two places that use it.
{
  const pg = await calOpen('2026-09-28T09:00:00+02:00');
  const edges = await pg.evaluate(() => [
    ['2026-09-28T09:00:00+02:00', '2026-09-29'],
    ['2026-10-02T09:00:00+02:00', '2026-10-05'],
    ['2026-10-03T09:00:00+02:00', '2026-10-05'],
    ['2026-10-04T09:00:00+02:00', '2026-10-05'],
    ['2026-10-24T23:30:00+02:00', '2026-10-26'],
    ['2026-10-25T00:30:00+02:00', '2026-10-26'],
    ['2026-03-27T09:00:00+01:00', '2026-03-30'],
    ['2026-10-30T09:00:00+01:00', '2026-11-02'],
    ['2026-12-31T09:00:00+01:00', '2027-01-01'],
    ['2027-12-31T09:00:00+01:00', '2028-01-03'],
  ].map(([at, want]) => ({ at, want, got: nextWorkingDay(new Date(at)) })));
  const wrong = edges.filter((e) => e.got !== e.want);
  check('the next working day is right at every calendar edge', !wrong.length, JSON.stringify(wrong));
  const rejected = await pg.evaluate(() => ['2026-13-45', '2026-02-30', '0020-01-01', '', 'x', null].map((s) => parseDay(s)));
  check('parseDay rejects days that are not real', rejected.every((d) => d === null));
  check('and reads one that is, at local noon', await pg.evaluate(() => { const d = parseDay('2026-10-25'); return d && d.getHours() === 12 && d.getDate() === 25; }));
  await pg.close();
}
{
  const pg = await calOpen('2026-10-02T09:00:00+02:00', {});
  check('a Friday first run dates the plan Monday', (await pg.evaluate(() => openDay)) === '2026-10-05', await pg.evaluate(() => openDay));
  await pg.evaluate((t) => { localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, plan4('2026-10-01'));
  await pg.reload({ waitUntil: 'networkidle' });
  await pg.click('[data-act="clear-day"]');
  await pg.click('[data-act="clear-day"]');
  check('and so does a Friday Clear the day', (await pg.evaluate(() => openDay)) === '2026-10-05', await pg.evaluate(() => openDay));
  await pg.close();
}

// Item 2: one Start of day backup per local day. 00:30 in Oslo on 09-29 is
// still 09-28 in UTC.
for (const [seededAt, wantNew, what] of [
  ['2026-09-28T23:30:00+02:00', true, "yesterday evening's Start of day backup leads to a new one"],
  ['2026-09-29T00:10:00+02:00', false, "one taken at ten past midnight counts for today"],
]) {
  const seeded = [{ t: new Date(seededAt).toISOString(), label: 'Start of day', json: plan4('2026-09-25') }];
  const pg = await calOpen('2026-09-29T00:30:00+02:00', {
    'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': plan4('2026-09-30'), 'carcoord:backups': JSON.stringify(seeded),
  });
  const list = await pg.evaluate(() => Store.backups().map((b) => ({ t: b.t, label: b.label, json: b.json })));
  const starts = list.filter((b) => b.label === 'Start of day');
  check(`a Start of day backup per local day: ${what}`, starts.length === (wantNew ? 2 : 1), JSON.stringify(starts.map((b) => b.t)));
  check('the seeded backup differs from the plan opened, and every t is still an ISO string',
    seeded[0].json !== plan4('2026-09-30') && list.every((b) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(b.t)));
  await pg.close();
}

// Item 3: the line under the Date says what day the plan is for.
{
  const line = (pg) => pg.evaluate(() => {
    const el = document.getElementById('dateLine');
    return { text: el?.innerText.replace(/\s+/g, ' ').trim() || '', off: el?.classList.contains('off'), button: !!el?.querySelector('[data-act="set-tomorrow"]') };
  });
  // Tuesday 2026-09-29: the next working day is Wednesday 30/09.
  const pg = await calOpen('2026-09-29T09:00:00+02:00', { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': plan4('2026-09-30') });
  const quiet = await line(pg);
  check('the date line is quiet for the next working day', quiet.text === 'Wednesday 30/09, the next working day.' && !quiet.off && !quiet.button, JSON.stringify(quiet));
  check('the Date box shows the plan\'s day as dd/mm/yyyy', (await pg.inputValue('#date')) === '30/09/2026', await pg.inputValue('#date'));
  const cases = [
    ['29/09/2026', 'This plan is dated today, Tuesday 29/09. The next working day is Wednesday 30/09.'],
    ['28/09/2026', 'Monday 28/09 has passed. The next working day is Wednesday 30/09.'],
    ['01/10/2026', 'Thursday 01/10 is not the next working day, Wednesday 30/09.'],
    ['', 'Not a real day yet: type it as dd/mm/yyyy, or click the box for the calendar. The plan keeps'],
  ];
  for (const [typed, want] of cases) {
    await pg.fill('#date', typed);
    const got = await line(pg);
    check(`typing ${typed || 'nothing'}: the line warns and offers Set to tomorrow`, got.text.startsWith(want) && got.off && got.button, JSON.stringify(got));
    check(`and the focus stays in the Date box (${typed || 'nothing'})`, await pg.evaluate(() => document.activeElement?.id === 'date'));
  }
  check('typing a date leaves the warnings and stripes as they were', (await pg.locator('#tab-plan tbody tr.warn').count()) === 0);
  // Above the line, the plan's day large, and how far it is from today
  // (owner, 2026-10-01). Today here is Tuesday 29/09.
  const head = () => pg.locator('#dateHead').evaluate((el) => el.innerText.replace(/\s+/g, ' ').trim());
  for (const [typed, want] of [['30/09/2026', 'Wednesday 30/09/2026 Planning tomorrow'], ['29/09/2026', 'Tuesday 29/09/2026 Planning today'],
    ['28/09/2026', 'Monday 28/09/2026 Planning yesterday'], ['02/10/2026', 'Friday 02/10/2026 Planning three days ahead'],
    ['25/09/2026', 'Friday 25/09/2026 Planning four days ago'], ['20/10/2026', 'Tuesday 20/10/2026 Planning 21 days ahead'], ['', 'Not a date yet']]) {
    await pg.fill('#date', typed);
    same(`typing ${typed || 'nothing'}, the day above the line reads`, await head(), want);
  }
  check('in larger type than the page', await pg.locator('#dateHead .date-big').evaluate((el) => parseFloat(getComputedStyle(el).fontSize) >= 24));
  await pg.click('[data-act="set-tomorrow"]');
  check('Set to tomorrow sets the date and saves it', (await pg.evaluate(() => [openDay, localStorage.getItem('carcoord:pref:openDay')].join())) === '2026-09-30,2026-09-30');
  check('and the Date box shows it as dd/mm/yyyy', (await pg.inputValue('#date')) === '30/09/2026', await pg.inputValue('#date'));
  // The Date box reads dd/mm/yyyy in any browser language, and a few other
  // ways of writing it; the plan keeps YYYY-MM-DD, as it always has.
  const typedAs = async (typed) => { await pg.fill('#date', typed); return pg.evaluate(() => [openDay, localStorage.getItem('carcoord:pref:openDay')].join()); };
  for (const typed of ['02/10/2026', '2.10.2026', '2-10-2026', '2026-10-02']) {
    const got = await typedAs(typed);
    check(`typing ${typed} in the Date box sets and saves 2026-10-02`, got === '2026-10-02,2026-10-02', got);
  }
  // Half typed, or not a real day: the plan keeps its day and nothing is
  // saved; the day above the line and the line itself say so.
  for (const typed of ['02/10/20', '02/10/202', '31/09/2026', '10/13/2026']) {
    const got = await typedAs(typed);
    check(`typing ${typed} keeps the plan's day, 2026-10-02, and saves nothing new`, got === '2026-10-02,2026-10-02'
      && (await head()) === 'Not a date yet' && (await line(pg)).text.startsWith('Not a real day yet'), got);
  }
  await pg.fill('#date', '02/10/20');
  await pg.evaluate(() => render());
  check('a redraw meanwhile keeps what was typed in the box', (await pg.inputValue('#date')) === '02/10/20');
  await pg.fill('#date', '2.10.2026');
  await pg.locator('#date').blur();
  check('leaving the Date box writes what was typed as dd/mm/yyyy', (await pg.inputValue('#date')) === '02/10/2026', await pg.inputValue('#date'));
  await pg.fill('#date', '31/09/2026');
  await pg.locator('#date').blur();
  check('and a day left half typed goes back to the day the plan kept', (await pg.inputValue('#date')) === '02/10/2026'
    && (await head()) === 'Friday 02/10/2026 Planning three days ahead');
  // « ‹ › »: a month or a day either way, as if typed; the focus stays put.
  const stepBy = async (unit, by) => { await pg.click(`[data-act="date-step"][data-unit="${unit}"][data-by="${by}"]`); return pg.evaluate(() => [openDay, document.getElementById('date').value].join()); };
  same('› is a day later', await stepBy('day', 1), '2026-10-03,03/10/2026');
  same('‹ a day earlier', await stepBy('day', -1), '2026-10-02,02/10/2026');
  same('» a month later', await stepBy('month', 1), '2026-11-02,02/11/2026');
  same('« a month earlier', await stepBy('month', -1), '2026-10-02,02/10/2026');
  check('and the button keeps the focus, for another press', await pg.evaluate(() => document.activeElement?.dataset.unit === 'month'));
  await pg.fill('#date', '31/01/2027');
  same('a month on from the 31st is the month\'s last day', await stepBy('month', 1), '2027-02-28,28/02/2027');
  check('and it is saved', (await pg.evaluate(() => localStorage.getItem('carcoord:pref:openDay'))) === '2027-02-28');
  check('everything on the Date row is one height', new Set(await pg.locator('#planBar .btn, #date').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))).size === 1);
  // A click on the box opens the calendar, set to the plan's day; the keyboard
  // never does, so typing still works.
  await pg.evaluate(() => { window.pickerOpened = []; HTMLInputElement.prototype.showPicker = function () { window.pickerOpened.push(this.value); }; });
  await pg.click('#date');
  same('a click on the Date box opens the calendar, on the plan\'s day', await pg.evaluate(() => window.pickerOpened), ['2027-02-28']);
  await pg.focus('[data-act="date-step"][data-unit="day"][data-by="-1"]');
  await pg.keyboard.press('Tab');
  check('reaching it with Tab does not', await pg.evaluate(() => document.activeElement?.id === 'date' && window.pickerOpened.length === 1));
  await pg.fill('#date', '02/10/2026');
  // The calendar button opens the browser's own picker, on a date field kept
  // out of sight; a day picked there goes into the box as if typed.
  check('the calendar button sits beside the Date box, and its field is out of sight',
    await pg.locator('.date-box [data-act="pick-date"]').isVisible() && (await pg.locator('#datePick').evaluate((i) => getComputedStyle(i).opacity)) === '0');
  await pg.click('[data-act="pick-date"]');
  await pg.keyboard.press('Escape');
  await pg.locator('#datePick').evaluate((i) => { i.value = '2026-10-05'; i.dispatchEvent(new Event('change', { bubbles: true })); });
  check('a day picked from the calendar is written in the box as dd/mm/yyyy, set and saved',
    (await pg.inputValue('#date')) === '05/10/2026' && (await pg.evaluate(() => [openDay, localStorage.getItem('carcoord:pref:openDay')].join())) === '2026-10-05,2026-10-05');
  check('and the focus is back in the Date box', await pg.evaluate(() => document.activeElement?.id === 'date'));
  await pg.click('[data-act="set-tomorrow"]');
  await pg.fill('#date', '2026-10-01');
  await pg.focus('[data-act="set-tomorrow"]');
  await pg.keyboard.press('Enter');
  check('from the keyboard, Set to tomorrow leaves the focus in the Date box', await pg.evaluate(() => openDay === '2026-09-30' && document.activeElement?.id === 'date'));
  // A day later, coming back to the window redraws the line.
  await pg.clock.setFixedTime(new Date('2026-09-30T09:00:00+02:00'));
  await pg.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const nextDay = await line(pg);
  check('coming back to the window the next day redraws the line', nextDay.text.startsWith('This plan is dated today, Wednesday 30/09.') && nextDay.button, JSON.stringify(nextDay));
  await pg.setViewportSize({ width: 390, height: 844 });
  check('the warning fits a phone screen', await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await pg.close();
}
for (const [at, date, what] of [
  ['2026-10-02T09:00:00+02:00', '2026-10-03', 'a Friday open of a Saturday plan'],
  ['2026-10-03T09:00:00+02:00', '2026-10-04', 'a Saturday open of a Sunday plan'],
]) {
  const pg = await calOpen(at, { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': plan4(date) });
  const got = await pg.evaluate(() => { const el = document.getElementById('dateLine'); return { off: el.classList.contains('off'), button: !!el.querySelector('[data-act="set-tomorrow"]'), date: openDay }; });
  check(`${what} warns and offers Set to tomorrow`, got.off && got.button && got.date === date, JSON.stringify(got));
  await pg.close();
}

// Item 4: the week row follows the plan's day; templates, even ones an older
// copy set for a weekday, never offer themselves (owner, 2026-10-01).
{
  const tpl = (id, name, weekday) => ({ id, name, weekday, routes: [{ name: '1', driver: name, carId: '', positionId: '', round: '', highlight: false, gapBefore: false }] });
  const offers = (pg) => pg.locator('#notices [data-act="ask-template"]').count();
  // Friday 2026-10-02, the plan dated Monday 10-05.
  const pg = await calOpen('2026-10-02T09:00:00+02:00', { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': plan4('2026-10-05', {
    templates: [tpl('tm', 'Mondays', '1'), tpl('tw', 'Wednesdays', '3'), tpl('tf', 'Fridays', '5')],
    drivers: [{ id: 'd1', name: 'Ana', available: true }], driverGroups: [{ id: 'g1', name: 'Monday', driverIds: ['d1'] }],
  }) });
  check('a Monday plan with a template set for Mondays raises no offer', (await offers(pg)) === 0, await pg.locator('#notices').innerText());
  check("the week marks the plan's day", (await pg.locator('#planWeek .week-col[aria-current="date"]').getAttribute('data-day')) === '1');
  check('no word in the rail says today', !/today/i.test(await pg.locator('#tab-plan [data-panel="drivers"]').evaluate((el) => el.outerHTML)));
  const before = await pg.locator('#notices').innerHTML();
  await pg.fill('#date', '07/10/2026');
  check('typing a date leaves the notices alone', (await pg.locator('#notices').innerHTML()) === before);
  await pg.click('[data-act="tab"][data-tab="plan"]');
  await pg.click('[data-act="set-tomorrow"]');
  check('nor does Set to tomorrow raise one', (await offers(pg)) === 0);
  same('and the templates keep the days they were saved with', await pg.evaluate(() => ['tm', 'tw', 'tf'].map((id) => byId(state.templates, id).weekday)), ['1', '3', '5']);
  await pg.close();
}

// The plan's day's crew comes in with the date (owner, 2026-10-01): typing,
// picking, a day step and Set to tomorrow load that weekday's crew, as the
// week's Load does; a day with no crew changes nobody.
{
  const pg = await calOpen('2026-10-01T09:00:00+02:00', { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': devPlan });
  const inNow = () => pg.evaluate(() => state.drivers.filter((d) => d.available).map((d) => d.name).sort().join());
  const crewOf = (name) => pg.evaluate((n) => {
    const g = state.driverGroups.find((x) => x.name === n);
    return state.drivers.filter((d) => g.driverIds.includes(d.id)).map((d) => d.name).sort().join();
  }, name);
  await pg.fill('#date', '05/10/2026');
  same('typing a Monday brings Monday\'s crew in and sends the rest away', await inNow(), await crewOf('Monday crew'));
  check('and saves it', (await pg.evaluate(() => JSON.parse(localStorage.getItem('carcoord:v1')).drivers.filter((d) => d.available).length))
    === (await crewOf('Monday crew')).split(',').length);
  await pg.fill('#date', '02/10/2026');
  same('a Friday, Friday\'s', await inNow(), await crewOf('Friday'));
  await pg.click('[data-act="date-step"][data-unit="day"][data-by="1"]');
  same('a step to Saturday loads the Saturday crew', await inNow(), await crewOf('Lørdag gjeng'));
  const sat = await inNow();
  await pg.click('[data-act="date-step"][data-unit="day"][data-by="1"]');
  same('a Sunday, which has no crew, changes nobody', await inNow(), sat);
  check('the rail and the week show it', (await pg.locator('#planWeek .week-load.lit').count()) === 0
    && (await pg.locator('#tab-plan [data-panel="drivers"] .rail-row.away').count()) > 0);
  await pg.click('[data-act="set-tomorrow"]');
  same('Set to tomorrow loads its day\'s crew too', await inNow(), await crewOf('Friday'));
  check('with the week\'s Friday Load lit', (await pg.locator('#planWeek .week-col[data-day="5"] .week-load.lit').count()) === 1);
  // Only a real change to a whole date loads a crew (review, 2026-10-01).
  await pg.evaluate(() => { state.drivers.find((d) => d.name === 'Camilla').available = false; save(); render(); });
  await pg.fill('#date', '02/10/2026');
  check('retyping the day the plan has loads nothing: a driver set away by hand stays away',
    await pg.evaluate(() => !state.drivers.find((d) => d.name === 'Camilla').available));
  // Editing the day in place, key by key: "05" over "02" passes through
  // "0/10/2026", and the crew loads once, for the day finally written, with
  // the focus kept in the box all along.
  await pg.locator('#date').focus();
  await pg.keyboard.press('Home');
  await pg.keyboard.press('Shift+ArrowRight');
  await pg.keyboard.press('Shift+ArrowRight');
  await pg.keyboard.type('05');
  same('editing the day in place loads the crew of the day written', await inNow(), await crewOf('Monday crew'));
  check('and keeps the focus in the Date box, reading 05/10/2026', await pg.evaluate(() => document.activeElement?.id === 'date' && document.activeElement.value === '05/10/2026'));
  // Emptying the box to retype the same day keeps the day, saves nothing, and
  // so loads no crew over availability set by hand (review, 2026-10-01).
  await pg.evaluate(() => { state.drivers.find((d) => d.name === 'Camilla').available = true; save(); render(); });
  await pg.locator('#date').focus();
  await pg.keyboard.press('Control+a');
  await pg.keyboard.press('Backspace');
  check('an emptied Date box keeps the plan\'s day and saves no blank date', await pg.evaluate(() =>
    openDay === '2026-10-05' && localStorage.getItem('carcoord:pref:openDay') === '2026-10-05'));
  await pg.keyboard.type('05/10/2026');
  check('and typing the same day back loads no crew: Camilla, set in by hand, stays in',
    await pg.evaluate(() => state.drivers.find((d) => d.name === 'Camilla').available));
  await pg.fill('#date', '');
  await pg.locator('#date').blur();
  check('leaving it empty puts the plan\'s day back in the box', (await pg.inputValue('#date')) === '05/10/2026');
  // A date written with dots, as Norway writes it, loads its crew too.
  await pg.fill('#date', '02.10.2026');
  same('a date typed with dots loads that day\'s crew', await inNow(), await crewOf('Friday'));
  await pg.close();
}

// Wide screens (owner, 2026-10-01): from 2200 the map sits beside the route
// table, from 2400 the templates and the week side by side; below 1900
// nothing moves, and the other tabs keep their width, centred.
{
  const ctxW = await browser.newContext();
  const pw = await ctxW.newPage();
  await pw.goto(base, { waitUntil: 'networkidle' });
  await pw.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:pref:infoHint', 'done'); localStorage.setItem('carcoord:v1', t); }, devPlan);
  const boxes = () => pw.evaluate(() => Object.fromEntries(['.plan-table', '#planMap', '#planTemplates', '#planWeek', 'main'].map((sel) => {
    const b = document.querySelector(sel).getBoundingClientRect();
    return [sel, { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top + scrollY), bottom: Math.round(b.bottom + scrollY) }];
  })));
  for (const [w, beside, twoUnder] of [[1680, false, false], [1920, false, false], [2200, true, false], [2560, true, true], [3840, true, true]]) {
    await pw.setViewportSize({ width: w, height: 1200 });
    await pw.reload({ waitUntil: 'networkidle' });
    const b = await boxes();
    const mapBeside = b['#planMap'].left >= b['.plan-table'].right && b['#planMap'].top === b['.plan-table'].top;
    const sideBySide = b['#planWeek'].left >= b['#planTemplates'].right && b['#planWeek'].top === b['#planTemplates'].top;
    check(`at ${w}, the map ${beside ? 'sits beside' : 'stays under'} the route table, and the templates and the week ${twoUnder ? 'sit side by side' : 'stack'}`,
      mapBeside === beside && sideBySide === twoUnder && (await pw.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)), JSON.stringify(b));
  }
  await pw.setViewportSize({ width: 2560, height: 1200 });
  await pw.click('[data-act="tab"][data-tab="drivers"]');
  const main = await pw.evaluate(() => { const r = document.querySelector('main').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; });
  same('another tab keeps its 1680, centred', main, [440, 1680]);
  await ctxW.close();
}

// Item 7: a passed date moves on open, in memory, with Keep.
{
  const TUE = '2026-09-29T09:00:00+02:00';
  const mon = plan4('2026-09-28');
  const look = (pg) => pg.evaluate(() => ({
    date: openDay,
    saved: localStorage.getItem('carcoord:v1'),
    keep: document.querySelectorAll('#notices [data-act="keep-date"]').length,
    keepText: document.querySelector('#notices [data-act="keep-date"]')?.closest('.notice')?.innerText.replace(/\s+/g, ' ') || '',
  }));
  const keepAnyway = (pg) => pg.evaluate(() => { const b = document.createElement('button'); b.dataset.act = 'keep-date'; document.body.append(b); b.click(); b.remove(); });

  // The move itself, and nothing written.
  let pg = await calOpen(TUE, { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': mon });
  let got = await look(pg);
  check('a Tuesday open of a Monday plan opens Wednesday, with Keep', got.date === '2026-09-30' && got.keep === 1
    && got.keepText.includes("Monday 28/09 has passed, so Wednesday 30/09, the next working day, is open now. Monday 28/09's plan is kept under its own date."), JSON.stringify(got).slice(0, 300));
  check('and nothing is written at open', got.saved === mon);
  check('the Start of day backup holds the routes under their own date', await pg.evaluate(() => JSON.parse(Store.backups().find((b) => b.label === 'Start of day').json).routes[0].date === '2026-09-28'));
  await pg.reload({ waitUntil: 'networkidle' });
  got = await look(pg);
  check('a reload moves it again and offers Keep again, still writing nothing', got.date === '2026-09-30' && got.keep === 1 && got.saved === mon);
  // Keep before any change: the old date back, and still nothing written.
  await pg.click('#notices [data-act="keep-date"]');
  got = await look(pg);
  check('Keep before any change puts the old date back and writes nothing', got.date === '2026-09-28' && got.keep === 0 && got.saved === mon, JSON.stringify(got).slice(0, 200));
  check('and the line under the Date warns', await pg.evaluate(() => document.getElementById('dateLine').classList.contains('off')));
  // Wednesday has nothing of its own: it offers Monday's plan, and starting
  // from it leaves Monday's under its own date for Keep to open again.
  await pg.reload({ waitUntil: 'networkidle' });
  check('the moved-to day is empty and offers the passed day\'s plan', (await pg.locator('#tab-plan tbody tr').count()) === 0
    && (await pg.locator('#startFrom [data-act="start-day"][data-from="day"][data-day="2026-09-28"]').count()) === 1);
  await pg.click('#startFrom [data-act="start-day"][data-from="day"]');
  await pg.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').fill('Bea');
  const both = JSON.parse(await pg.evaluate(() => localStorage.getItem('carcoord:v1'))).routes.map((r) => `${r.date}:${r.driver}`);
  same('a real change saves both days, each under its own date', both, ['2026-09-28:Ana', '2026-09-30:Bea']);
  await pg.click('#notices [data-act="keep-date"]');
  check('Keep after a real change opens the passed day, as it was', (await pg.evaluate(() => openDay)) === '2026-09-28'
    && (await pg.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue()) === 'Ana');
  // Replaced plans and dates: Keep goes, and a keep-date sent anyway does nothing.
  for (const [what, act] of [
    ['a typed date', async () => { await pg.fill('#date', '2026-10-02'); await pg.click('[data-act="tab"][data-tab="plan"]'); }],
    // Set to tomorrow is only offered for a date that is not the next working
    // day, and a moved date always is: so, a window left open into Wednesday.
    ['Set to tomorrow', async () => {
      await pg.clock.setFixedTime(new Date('2026-09-30T09:00:00+02:00'));
      await pg.evaluate(() => window.dispatchEvent(new Event('focus')));
      await pg.click('[data-act="set-tomorrow"]');
    }],
    ['an import', async () => {
      await pg.click('[data-act="tab"][data-tab="data"]');
      await pg.setInputFiles('#importFile', { name: 'p.json', mimeType: 'application/json', buffer: Buffer.from(plan4('2026-09-30', { routes: [] })) });
      await pg.waitForFunction(() => state.routes.length === 0);
      await pg.click('[data-act="tab"][data-tab="plan"]');
    }],
  ]) {
    await pg.clock.setFixedTime(new Date(TUE));
    await pg.evaluate((t) => { localStorage.setItem('carcoord:v1', t); }, mon);
    await pg.reload({ waitUntil: 'networkidle' });
    await act();
    const was = await look(pg);
    await keepAnyway(pg);
    const after = await look(pg);
    check(`after ${what}, Keep has gone and a keep-date sent anyway changes nothing`, was.keep === 0 && after.date === was.date && after.saved === was.saved, JSON.stringify({ was: was.date, after: after.date }));
  }
  await pg.close();

  // Friday, Saturday and Sunday opens of a Thursday plan all give Monday.
  for (const at of ['2026-10-02T09:00:00+02:00', '2026-10-03T09:00:00+02:00', '2026-10-04T09:00:00+02:00']) {
    pg = await calOpen(at, { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': plan4('2026-10-01') });
    check(`an open at ${at.slice(0, 10)} of a Thursday plan shows Monday`, (await pg.evaluate(() => openDay)) === '2026-10-05');
    await pg.close();
  }
  // No move: today, the next working day, not a real day, unreadable, first run.
  for (const [what, items, date] of [
    ['a plan dated today', { 'carcoord:v1': plan4('2026-09-29') }, '2026-09-29'],
    ['a plan for the next working day', { 'carcoord:v1': plan4('2026-09-30') }, '2026-09-30'],
    ['a date that is not a real day', { 'carcoord:v1': plan4('2026-13-45') }, '2026-09-30'],
    ['an unreadable save', { 'carcoord:v1': '{not json' }, '2026-09-30'],
    ['a first run', {}, '2026-09-30'],
  ]) {
    pg = await calOpen(TUE, { 'carcoord:pref:seenUpdate': '@V', ...items });
    got = await look(pg);
    check(`${what} is not moved and has no Keep`, got.date === date && got.keep === 0, JSON.stringify(got).slice(0, 160));
    await pg.close();
  }
  // A save from a newer version: moved in memory, its warning stays, Keep writes nothing.
  const newerMon = JSON.stringify({ ...JSON.parse(mon), schemaVersion: 99 });
  pg = await calOpen(TUE, { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': newerMon });
  got = await look(pg);
  check('a newer-version save is moved in memory, its warning kept, nothing written', got.date === '2026-09-30' && got.keep === 1 && got.saved === newerMon
    && (await pg.locator('#notices .notice.warn', { hasText: 'newer version' }).count()) === 1);
  await pg.click('#notices [data-act="keep-date"]');
  check('and Keep on it writes nothing', (await look(pg)).saved === newerMon);
  await pg.close();
  // The update note stays last, below Keep.
  pg = await calOpen(TUE, { 'carcoord:v1': mon });
  check('Keep comes before the update note, which stays last', await pg.evaluate(() => {
    const all = [...document.querySelectorAll('#notices .notice')];
    const k = all.findIndex((n) => n.querySelector('[data-act="keep-date"]'));
    const u = all.findIndex((n) => n.classList.contains('update'));
    return k >= 0 && u === all.length - 1 && k < u;
  }));
  await pg.setViewportSize({ width: 390, height: 844 });
  check('the Keep notice fits a phone screen', await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await pg.close();
  // The save file: Reconnect writes the plan, its routes still under their
  // own date; the open day is never in it, and Keep writes nothing anywhere.
  pg = await calOpen(TUE, { 'carcoord:pref:seenUpdate': '@V', 'carcoord:v1': mon });
  await linkStandIn(pg, mon);
  await pg.evaluate(() => { tab = 'data'; render(); });
  await pg.click('[data-act="reconnect-file"]');
  await pg.waitForFunction(() => window.__disk.writes > 0, null, { timeout: 3000 }).catch(() => {});
  const fileWas = await pg.evaluate(() => window.__disk.text);
  check('after Reconnect the file holds Monday\'s plan under Monday, whatever day is open', (JSON.parse(fileWas).routes[0].date || JSON.parse(fileWas).date) === '2026-09-28');
  await pg.click('#notices [data-act="keep-date"]');
  await pg.evaluate(() => Store.flush());
  const fileNow = await pg.evaluate(() => ({ file: window.__disk.text, saved: localStorage.getItem('carcoord:v1') }));
  check('Keep writes nothing to the file or here', fileNow.file === fileWas && fileNow.saved === mon, JSON.stringify(fileNow).slice(0, 120));
  await pg.close();
}
// A move that throws: the plan is drawn as saved, and everything after it runs.
{
  const ctxThrow = await browser.newContext({ timezoneId: 'Europe/Oslo' });
  await ctxThrow.route('**/app.js*', async (route) => {
    const res = await route.fetch();
    route.fulfill({ response: res, body: (await res.text()).replace('function moveDateOnOpen() {', 'function moveDateOnOpen() {\n  throw new Error(\'date move broken on purpose\');') });
  });
  const pg = await ctxThrow.newPage();
  const errs = [], warns = [];
  pg.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); if (m.type() === 'warning') warns.push(m.text()); });
  pg.on('pageerror', (e) => errs.push(String(e)));
  await pg.clock.setFixedTime(new Date('2026-09-29T09:00:00+02:00'));
  await pg.goto(base, { waitUntil: 'networkidle' });
  await pg.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:v1', t); }, plan4('2026-09-28'));
  await pg.reload({ waitUntil: 'networkidle' });
  const got = await pg.evaluate(() => ({ date: openDay, keep: document.querySelectorAll('[data-act="keep-date"]').length, note: document.querySelectorAll('#notices .notice.update').length, rows: document.querySelectorAll('#tab-plan tbody tr').length }));
  check('a move that throws leaves the saved date, no Keep, and the note and the plan drawn', got.date === '2026-09-28' && got.keep === 0 && got.note === 1 && got.rows === 1, JSON.stringify(got));
  check('and logs only a warning', !errs.length && warns.some((w) => w.includes('date move skipped')), errs.join(' | '));
  await ctxThrow.close();
}

// --- the calendar: done ---
check('the calendar cases log no console errors', calErrors.length === 0, calErrors.join(' | '));
await calCtx.close();

// --- a press that changes nothing saves nothing ---
// With a save file linked and allowed, every press below leaves carcoord:v1
// byte for byte and writes nothing to the file, while still doing what it
// shows. Presses that do change something still save to both.
const noCtx = await browser.newContext();
const np = await noCtx.newPage();
const npErrors = [];
np.on('console', (m) => m.type() === 'error' && npErrors.push(m.text()));
np.on('pageerror', (e) => npErrors.push(String(e)));
await np.goto(base, { waitUntil: 'networkidle' });
const npPlan = await np.evaluate(() => {
  const date = nextWorkingDay();
  return JSON.stringify({
    schemaVersion: 5, date, qrOnSheet: false,
    labels: [{ id: 'L1', name: 'Workshop', color: '#6a1b9a', onSheet: false }],
    cars: [{ id: 'c1', reg: 'NP11111', labelId: 'L1', note: '' }, { id: 'c2', reg: 'NP22222', labelId: '', note: '' }],
    positions: [], templates: [{ id: 't1', name: 'Usual', weekday: '', routes: [{ name: '1', driver: 'Ana', carId: 'c1', positionId: '', round: '', highlight: false, gapBefore: false }] }],
    drivers: [{ id: 'd1', name: 'Ana', available: true, labelId: '', note: '' }, { id: 'd2', name: 'Bo', available: true, labelId: '', note: '' }],
    driverGroups: [{ id: 'g1', name: WEEKDAYS[parseDay(date).getDay()], driverIds: ['d1', 'd2'] }, { id: 'g2', name: 'Reserves', driverIds: ['d1'] }],
    routes: [
      { id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: '', round: '', highlight: false, gapBefore: false },
      { id: 'r2', name: '2', driver: 'Bo', carId: 'c2', positionId: '', round: '', highlight: false, gapBefore: false },
    ],
  });
});
await np.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, npPlan);
await np.reload({ waitUntil: 'networkidle' });
await linkStandIn(np, npPlan, { perm: 'granted' });
const npSaved = () => np.evaluate(async () => { await Store.flush(); return { v1: localStorage.getItem('carcoord:v1'), writes: window.__disk.writes }; });
const npStart = await npSaved();
const noop = async (what, act) => {
  const was = await npSaved();
  await act();
  const now = await npSaved();
  check(`a press that changes nothing saves nothing: ${what}`, now.v1 === was.v1 && now.writes === was.writes, `${was.writes} -> ${now.writes} writes`);
};
await noop('Up on the first row', () => np.locator('#tab-plan tbody tr').first().locator('[data-act="up"]').click());
await noop('Down on the last row', () => np.locator('#tab-plan tbody tr').last().locator('[data-act="down"]').click());
await noop('All when everyone is in', () => np.click('#tab-plan [data-act="all-in"]'));
await noop('the lit Load', () => np.click('#planWeek .week-load.lit'));
await noop('a tag to the tag it has', async () => {
  await np.click('#tab-plan [data-act="tag"][data-kind="car"][data-id="c1"]');
  await np.click('#tagMenu .tag-choice.on');
});
await noop('a label chip that is already on', async () => {
  await np.click('[data-act="tab"][data-tab="cars"]');
  await np.locator('#tab-cars .chip.on[data-label="L1"]').first().click();
  await np.click('[data-act="tab"][data-tab="plan"]');
});
await noop('adding a car that is already there', async () => {
  await np.click('[data-act="tab"][data-tab="cars"]');
  await np.fill('#newCar', 'NP11111');
  await np.click('#tab-cars [data-act="add-car"]');
  await np.click('[data-act="tab"][data-tab="plan"]');
});
await noop('picking the car already chosen', async () => {
  await np.locator('#tab-plan tbody tr').first().locator('[data-field="carId"]').click();
  await np.click('#picker .pick.on');
});
await noop('opening an \u24d8, another, and shutting them', async () => {
  await np.click('#tab-plan .info-btn[data-info="plan-routes"]');
  await np.click('#tab-plan .info-btn[data-info="plan-drivers"]');
  await np.click('#infoBubble [data-info-close]');
  await np.click('#tab-plan .info-btn[data-info="plan-date"]');
  await np.keyboard.press('Escape');
});
await noop('asking to load a template', () => np.click('#tab-plan .tpl [data-act="ask-template"]'));
check('and the question is still asked', (await np.locator('#notices .notice.warn [data-act="load-template"]').count()) === 1);
check('nothing was written in all of that', (await npSaved()).writes === npStart.writes && (await npSaved()).v1 === npStart.v1);
// And a press that changes something still saves both.
for (const [what, act] of [
  ['Mark', () => np.locator('#tab-plan tbody tr').first().locator('[data-act="toggle"][data-field="highlight"]').click()],
  ['Add route', () => np.click('#tab-plan [data-act="add-route"]')],
  ['another crew', () => np.click('#tab-plan .rail-groups [data-act="apply-group"]')],
]) {
  const was = await npSaved();
  await act();
  await np.waitForFunction((n) => window.__disk.writes > n, was.writes, { timeout: 3000 }).catch(() => {});
  const now = await npSaved();
  check(`a press that changes something still saves: ${what}`, now.v1 !== was.v1 && now.writes > was.writes, `${was.writes} -> ${now.writes} writes`);
}
check('the no-op cases log no console errors', npErrors.length === 0, npErrors.join(' | '));
await noCtx.close();

// --- under the route list: templates, the week, the map's slot ---
// A context of its own. The route table comes first, and what sits under it
// sits right under it, however long the Drivers and Cars panels beside it.
const layCtx = await browser.newContext({ viewport: { width: 1680, height: 940 } });
const lp = await layCtx.newPage();
const lpErrors = [];
lp.on('console', (m) => m.type() === 'error' && lpErrors.push(m.text()));
lp.on('pageerror', (e) => lpErrors.push(String(e)));
await lp.goto(base, { waitUntil: 'networkidle' });
const layPlan = (extra = {}) => lp.evaluate((extra) => {
  localStorage.clear();
  localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION);
  localStorage.setItem('carcoord:v1', JSON.stringify({
    schemaVersion: 6, date: nextWorkingDay(), qrOnSheet: false, labels: [], driverTags: [], positions: [], weekdayTemplates: true,
    cars: Array.from({ length: 17 }, (_, i) => ({ id: `c${i}`, reg: `LY${10000 + i}`, labelId: '', note: '' })),
    drivers: Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, name: `Driver ${i + 1}`, available: true, tagId: '', note: '' })),
    driverGroups: [], templates: [{ id: 't1', name: 'Usual', weekday: '', routes: [] }],
    routes: ['1', '2', '3'].map((name) => ({ id: `r${name}`, name, driver: '', carId: '', positionId: '', round: '', highlight: false, gapBefore: false })),
    ...extra,
  }));
}, extra);
const boxOf = (sel) => lp.evaluate((sel) => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r && { top: r.top + scrollY, bottom: r.bottom + scrollY, left: r.left }; }, sel);
await layPlan();
await lp.reload({ waitUntil: 'networkidle' });
{
  const table = await boxOf('#tab-plan .plan-table');
  const shelf = await boxOf('#planTemplates');
  const rail = await boxOf('#tab-plan .rail');
  check('with a rail longer than the plan, the templates sit right under the route list',
    rail.bottom > table.bottom + 100 && shelf.top >= table.bottom && shelf.top - table.bottom <= 30 && Math.abs(shelf.left - table.left) <= 1,
    JSON.stringify({ table, shelf, rail }));
  await lp.setViewportSize({ width: 1100, height: 900 });
  const [r2, t2, s2] = [await boxOf('#tab-plan .rail'), await boxOf('#tab-plan .plan-table'), await boxOf('#planTemplates')];
  check('at 1100 the page reads rail, route list, templates', r2.top < t2.top && t2.bottom <= s2.top, JSON.stringify({ r2, t2, s2 }));
  await lp.setViewportSize({ width: 1680, height: 940 });
}

// The week fixture: five drivers, all in, and crews for Monday, Tuesday
// (stored out of roster order, Bo in Monday too), a weekend crew, a second
// Monday, Saturday, and an empty Sunday.
const weekDrivers = ['Ana', 'Bo', 'Cai', 'Dee', 'Efe'].map((name, i) => ({ id: `d${i}`, name, available: true, tagId: '', note: '' }));
const weekGroups = [
  { id: 'g1', name: 'Monday', driverIds: ['d0', 'd1'] },
  { id: 'g2', name: 'Tuesdays', driverIds: ['d3', 'd1', 'd2'] },
  { id: 'g3', name: 'Weekend crew', driverIds: ['d3'] },
  { id: 'g4', name: 'Mon', driverIds: ['d4'] },
  { id: 'g5', name: 'Lørdag gjeng', driverIds: ['d2', 'd3'] },
  { id: 'g6', name: 'Sunday', driverIds: [] },
];
const loadWeek = async (extra = {}) => {
  await layPlan({ drivers: weekDrivers, driverGroups: weekGroups, ...extra });
  await lp.reload({ waitUntil: 'networkidle' });
};
const weekView = () => lp.evaluate(() => [...document.querySelectorAll('#planWeek .week-col')].map((c) => ({
  day: c.querySelector('.week-day').textContent,
  quiet: c.classList.contains('quiet'),
  load: !!c.querySelector('[data-act="apply-group"]'),
  lit: !!c.querySelector('.week-load.lit'),
  marked: c.getAttribute('aria-current') === 'date',
  names: [...c.querySelectorAll('li')].map((li) => li.textContent + (li.classList.contains('away') ? ' (away)' : '')),
  count: c.querySelector('.week-count')?.textContent || '',
})));
const inNow = () => lp.evaluate(() => state.drivers.filter((d) => d.available).map((d) => d.name).join(','));
const v1Minus = () => lp.evaluate(() => { const p = JSON.parse(localStorage.getItem('carcoord:v1')); delete p.date; p.drivers = p.drivers.map(({ available, ...d }) => d); return JSON.stringify(p); });
await loadWeek();
{
  let w = await weekView();
  same('the week: Monday to Friday, Wednesday to Friday quiet with no Load',
    w.map((c) => `${c.day}${c.quiet ? '-' : ''}${c.load ? '' : ' (no Load)'}`), ['Monday', 'Tuesday', 'Wednesday- (no Load)', 'Thursday- (no Load)', 'Friday- (no Load)']);
  same('Tuesday lists its crew in roster order', w[1].names, ['Bo', 'Cai', 'Dee']);
  const planDay = await lp.evaluate(() => planWeekday());
  same("the plan's day is the marked column", w.filter((c) => c.marked).map((c) => c.day),
    planDay >= 1 && planDay <= 5 ? [['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][planDay]] : []);
  await lp.evaluate(() => { const d = parseDay(openDay); d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7)); openDay = dayString(d); render(); });
  check('a Saturday plan marks no column', (await weekView()).every((c) => !c.marked));
  await lp.reload({ waitUntil: 'networkidle' });
  // Bo away, from the rail: greyed and counted in Monday and in Tuesday.
  await lp.click('#tab-plan [data-panel="drivers"] .rail-row[data-id="d1"] [data-act="toggle"][data-field="available"]');
  w = await weekView();
  check('a driver set away is greyed and counted in every column they are in',
    w[0].names.includes('Bo (away)') && w[1].names.includes('Bo (away)') && w[0].count.endsWith('· 1 away') && w[1].count.endsWith('· 1 away'), JSON.stringify(w.slice(0, 2)));
  // Load: that crew in, everyone else away, and nothing else changed.
  const notesBefore = await lp.locator('#notices .notice').count();
  const restBefore = await v1Minus();
  await lp.focus('#planWeek .week-col[data-day="1"] [data-act="apply-group"]');
  await lp.keyboard.press('Enter');
  w = await weekView();
  check("Load on Monday makes exactly Monday's crew the ones in, and lights it", (await inNow()) === 'Ana,Bo' && w[0].lit && !w[1].lit);
  check('and keeps the keyboard on Load', await lp.evaluate(() => document.activeElement?.matches('#planWeek .week-col[data-day="1"] [data-act="apply-group"]')));
  await lp.click('#planWeek .week-col[data-day="2"] [data-act="apply-group"]');
  check("Tuesday's Load then makes exactly Tuesday's crew the ones in", (await inNow()) === 'Bo,Cai,Dee');
  check('each Load adds no notice, and saves only who is in', (await lp.locator('#notices .notice').count()) === notesBefore && (await v1Minus()) === restBefore);
  // With the rail's question open at 1600, the next Load stays under the pointer.
  await lp.setViewportSize({ width: 1600, height: 940 });
  await lp.click('#tab-plan .rail-groups [data-act="group-empty"]');   // Sunday's chip asks
  const next = () => lp.evaluate(() => { const r = document.querySelector('#planWeek .week-col[data-day="2"] [data-act="apply-group"]').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)].join(); });
  const at = await next();
  await lp.click('#planWeek .week-col[data-day="1"] [data-act="apply-group"]');
  check("a Load leaves the next column's Load under the pointer", (await next()) === at, `${at} -> ${await next()}`);
  await lp.setViewportSize({ width: 1680, height: 940 });
}
// A long roster scrolled down: Load takes the rail's list back to its top.
{
  await layPlan({ driverGroups: [{ id: 'gm', name: 'Monday', driverIds: Array.from({ length: 16 }, (_, i) => `d${i}`) }] });
  await lp.reload({ waitUntil: 'networkidle' });
  await lp.evaluate(() => { const l = document.querySelector('#tab-plan [data-keep-scroll="drivers"]'); l.scrollTop = l.scrollHeight; l.dispatchEvent(new Event('scroll')); });
  await lp.click('#planWeek .week-col[data-day="1"] [data-act="apply-group"]');
  check("a Load takes the rail's driver list back to its top", await lp.evaluate(() => document.querySelector('#tab-plan [data-keep-scroll="drivers"]').scrollTop === 0));
}

// The rail beside the longer plan: at 1280x850 and 1600x940, on a dev-sized
// plan, with the week in view, the rail still ends inside the window, and the
// last car in its list can be reached.
{
  await layPlan({
    routes: Array.from({ length: 15 }, (_, i) => ({ id: `r${i}`, name: String(i + 1), driver: '', carId: '', positionId: '', round: '', highlight: false, gapBefore: false })),
    driverGroups: [{ id: 'gm', name: 'Monday', driverIds: Array.from({ length: 16 }, (_, i) => `d${i}`) }],
  });
  for (const [width, height] of [[1280, 850], [1600, 940]]) {
    await lp.setViewportSize({ width, height });
    await lp.reload({ waitUntil: 'networkidle' });
    await lp.evaluate(() => document.getElementById('planWeek').scrollIntoView({ block: 'center' }));
    const fits = await lp.evaluate(() => document.querySelector('#tab-plan .rail').getBoundingClientRect().bottom <= innerHeight + 1);
    check(`at ${width}x${height}, with the week in view, the rail ends inside the window`, fits);
    const last = await lp.evaluate(() => {
      const list = document.querySelector('#tab-plan [data-panel="cars"] .rail-list');
      list.scrollTop = list.scrollHeight;
      const row = list.lastElementChild.getBoundingClientRect();
      const hit = document.elementFromPoint(row.left + row.width / 2, row.top + row.height / 2);
      return !!hit && list.lastElementChild.contains(hit);
    });
    check(`at ${width}x${height}, the last car in the list can be reached`, last);
  }
  await lp.setViewportSize({ width: 1680, height: 940 });
}

// The week at narrow widths: one row of five, never wrapped, and nothing
// moving under the pointer when a Load changes who is in.
{
  const weekGroupsAll = [0, 1, 2, 3, 4].map((i) => ({ id: `w${i + 1}`, name: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'][i], driverIds: [`d${i}`, `d${(i + 1) % 5}`] }));
  await layPlan({ drivers: weekDrivers, driverGroups: [...weekGroupsAll, { id: 'gx', name: 'Sunday', driverIds: [] }] });
  const cols = () => lp.evaluate(() => {
    const box = document.querySelector('#planWeek .week-cols');
    const cs = [...box.children].map((c) => c.getBoundingClientRect());
    return { tops: new Set(cs.map((r) => Math.round(r.top))).size, minWidth: Math.min(...cs.map((r) => r.width)), scrolls: box.scrollWidth > box.clientWidth + 1, right: box.getBoundingClientRect().right };
  });
  const loads = () => lp.evaluate(() => [...document.querySelectorAll('#planWeek [data-act="apply-group"]')].map((b) => { const r = b.getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}`; }).join(' '));
  for (const width of [1280, 1181, 1100, 900]) {
    await lp.setViewportSize({ width, height: 850 });
    await lp.reload({ waitUntil: 'networkidle' });
    const c = await cols();
    check(`at ${width}, the five columns sit on one row, each at least 140px, with no sideways scroll`, c.tops === 1 && c.minWidth >= 140 && !c.scrolls, JSON.stringify(c));
    if (width === 1181 || width === 900) {
      let moved = '';
      for (let i = 0; i < 5; i++) {
        await lp.evaluate(() => document.getElementById('planWeek').scrollIntoView({ block: 'center' }));
        const before = await loads();
        await lp.locator('#planWeek [data-act="apply-group"]').nth(i).click();
        const after = await loads();
        if (after !== before) moved += ` Load ${i + 1}: ${before} -> ${after}`;
      }
      check(`at ${width}, each Load leaves every Load where it was`, !moved, moved);
    }
    if (width === 1100) {
      // The rail sits above the week here: with its question open, a Load
      // still leaves the next column's Load under the pointer.
      await lp.click('#tab-plan .rail-groups [data-act="group-empty"]');
      await lp.evaluate(() => document.getElementById('planWeek').scrollIntoView({ block: 'center' }));
      const at = await lp.evaluate(() => { const r = document.querySelectorAll('#planWeek [data-act="apply-group"]')[1].getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}`; });
      await lp.locator('#planWeek [data-act="apply-group"]').first().click();
      const now = await lp.evaluate(() => { const r = document.querySelectorAll('#planWeek [data-act="apply-group"]')[1].getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}`; });
      check('at 1100, with the rail above and its question open, the next Load stays under the pointer', now === at, `${at} -> ${now}`);
    }
  }
  // A phone: the week scrolls in its own box, and keeps its place across a Load.
  await lp.setViewportSize({ width: 390, height: 844 });
  await lp.reload({ waitUntil: 'networkidle' });
  const phone = await cols();
  check('at 390, the week box stays inside the window, its columns at least 140px', phone.right <= 391 && phone.minWidth >= 140 && phone.scrolls, JSON.stringify(phone));
  await lp.evaluate(() => { const b = document.querySelector('#planWeek .week-cols'); b.scrollLeft = 300; b.dispatchEvent(new Event('scroll')); });
  const left = await lp.evaluate(() => document.querySelector('#planWeek .week-cols').scrollLeft);
  await lp.locator('#planWeek [data-act="apply-group"]').nth(3).click();
  check('and keeps its sideways place across a Load', left > 0 && (await lp.evaluate(() => document.querySelector('#planWeek .week-cols').scrollLeft)) === left);
  await lp.setViewportSize({ width: 1680, height: 940 });
}

// An empty weekday saves who is in as its crew, from its own column.
{
  const writes = () => lp.evaluate(() => {
    window.__w = 0;
    const save = Store.save; Store.save = (...a) => { window.__w++; return save(...a); };
    const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'carcoord:v1') window.__w++; return set.call(this, k, v); };
  });
  // Everything but the groups, and who is in, which this test itself changes.
  // Top-level keys sorted: the fixture was written in its own order, and the
  // app's first save writes the plan in the app's.
  // Read as this build reads it, so the first save's move to schema 7 is not
  // taken for a change.
  const groupsOnly = () => lp.evaluate(() => { const p = Store.migrate(JSON.parse(localStorage.getItem('carcoord:v1')), defaults).state; delete p.driverGroups; delete p.date; p.drivers = p.drivers.map(({ available, ...d }) => d); return JSON.stringify(Object.fromEntries(Object.entries(p).sort(([a], [b]) => (a < b ? -1 : 1)))); });
  const wed = '#planWeek .week-col[data-day="3"]';
  await loadWeek();
  const allIn = (await lp.locator(`${wed} [data-act="save-day-crew"]`).innerText()).trim();
  check('with everyone in, the button says so and warns', allIn === "Save all 5 as Wednesday's crew"
    && (await lp.locator(`${wed} [data-act="save-day-crew"]`).getAttribute('title')).startsWith('That is everyone on the roster'), allIn);
  // Efe goes away in the page, without a redraw: the count is taken at the click.
  const rest = await groupsOnly();
  const notes = await lp.locator('#notices .notice').count();
  await lp.evaluate(() => { state.drivers[4].available = false; });
  await lp.focus(`${wed} [data-act="save-day-crew"]`);
  await lp.keyboard.press('Enter');
  const saved = await lp.evaluate(() => state.driverGroups.filter((g) => groupWeekday(g.name) === 3).map((g) => g.driverIds.join()));
  check("Wednesday's Save takes who is in at the click", JSON.stringify(saved) === '["d0,d1,d2,d3"]', JSON.stringify(saved));
  check('and the column lists that crew with its Load lit', await lp.evaluate((sel) => {
    const c = document.querySelector(sel);
    return !!c.querySelector('.week-load.lit') && [...c.querySelectorAll('li')].map((l) => l.textContent).join() === 'Ana,Bo,Cai,Dee';
  }, wed));
  check('from the keyboard, the focus lands on the new Load', await lp.evaluate((sel) => document.activeElement?.matches(`${sel} [data-act="apply-group"]`), wed));
  // Thursday next: still no notice, and only the groups changed.
  await lp.click('#planWeek .week-col[data-day="4"] [data-act="save-day-crew"]');
  check('saving Wednesday then Thursday adds no notice', (await lp.locator('#notices .notice').count()) === notes);
  check('and changes the saved plan only in its day groups', (await groupsOnly()) === rest);
  // An empty Thursday crew is filled, not doubled, and nobody is sent away.
  await layPlan({ drivers: weekDrivers, driverGroups: [...weekGroups, { id: 'gt', name: 'Thursday', driverIds: [] }] });
  await lp.reload({ waitUntil: 'networkidle' });
  await lp.click('#planWeek .week-col[data-day="4"] [data-act="save-day-crew"]');
  check("an empty Thursday crew is filled, not doubled, and nobody goes away", await lp.evaluate(() =>
    state.driverGroups.filter((g) => groupWeekday(g.name) === 4).length === 1 && state.driverGroups.find((g) => g.id === 'gt').driverIds.length === 5
    && state.drivers.every((d) => d.available)));
  // Nothing to do: nobody in, or a crew added meanwhile. No write either way.
  await loadWeek();
  await lp.evaluate(() => { state.drivers.forEach((d) => { d.available = false; }); });
  await writes();
  await lp.click(`${wed} [data-act="save-day-crew"]`);
  check('a Save that finds nobody in writes nothing, and says why', (await lp.evaluate(() => window.__w)) === 0
    && (await lp.locator(`${wed} .week-none`, { hasText: 'Nobody is in to save' }).count()) === 1);
  await loadWeek();
  await lp.evaluate(() => { state.driverGroups.push({ id: 'gw', name: 'Wednesday', driverIds: ['d0'] }); });
  await writes();
  await lp.click(`${wed} [data-act="save-day-crew"]`);
  check('a Save that finds a crew added meanwhile writes nothing, and shows the crew with Load and no Save',
    (await lp.evaluate(() => window.__w)) === 0 && (await lp.locator(`${wed} [data-act="apply-group"]`).count()) === 1
    && (await lp.locator(`${wed} [data-act="save-day-crew"]`).count()) === 0);
  await lp.reload({ waitUntil: 'networkidle' });
}

// The chip line: All, then every crew with no column, in the Drivers tab's
// order. Saturday's and Sunday's crews, and a Monday named twice, keep a
// button there, so nothing the old row did is lost.
{
  await loadWeek();
  const chipTexts = () => lp.locator('#tab-plan .rail-groups .btn').evaluateAll((bs) => bs.map((b) => b.textContent.trim() + (b.classList.contains('on') ? '*' : '')));
  same('on the week fixture, the chip line reads All, then every crew with no column', await chipTexts(), ['All*', 'Weekend crew', 'Mon', 'Lørdag gjeng', 'Sunday']);
  await lp.click('#tab-plan .rail-groups [data-act="apply-group"][data-id="g5"]');
  check("Lørdag gjeng makes exactly Cai and Dee the ones in, and is lit", (await inNow()) === 'Cai,Dee' && (await chipTexts()).includes('Lørdag gjeng*'));
  await lp.click('#tab-plan .rail-groups [data-act="group-empty"]');
  check('Sunday, empty, is quiet, sends nobody away and asks', (await inNow()) === 'Cai,Dee'
    && (await lp.locator('#tab-plan .day-ask', { hasText: 'Sunday has nobody in it yet' }).count()) === 1);
  await lp.click('#tab-plan .rail-groups [data-act="all-in"]');
  check('All puts everyone in', (await inNow()) === 'Ana,Bo,Cai,Dee,Efe');
  for (const [what, groups] of [['only Monday-to-Friday crews', weekGroups.filter((g) => ['g1', 'g2'].includes(g.id))], ['drivers but no groups', []]]) {
    await layPlan({ drivers: weekDrivers, driverGroups: groups });
    await lp.reload({ waitUntil: 'networkidle' });
    same(`with ${what}, the chip line still shows All`, await chipTexts(), ['All*']);
  }
}

// "Use for today" on an empty group, on the Drivers tab: nobody changes, it
// says why, and nothing is written — not even on a save from a newer version.
{
  const empty = { drivers: weekDrivers, driverGroups: [{ id: 'ge', name: 'Nights', driverIds: [] }] };
  for (const newer of [false, true]) {
    await layPlan(newer ? { ...empty, schemaVersion: 99 } : empty);
    await lp.reload({ waitUntil: 'networkidle' });
    const savedWas = await lp.evaluate(() => localStorage.getItem('carcoord:v1'));
    await lp.evaluate(() => {
      window.__w = 0;
      const save = Store.save; Store.save = (...a) => { window.__w++; return save(...a); };
      const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'carcoord:v1') window.__w++; return set.call(this, k, v); };
    });
    await lp.click('[data-act="tab"][data-tab="drivers"]');
    await lp.click('#tab-drivers [data-act="apply-group"][data-id="ge"]');
    const after = await lp.evaluate(() => ({ inAll: state.drivers.every((d) => d.available), writes: window.__w, saved: localStorage.getItem('carcoord:v1') }));
    const what = newer ? 'on a save from a newer version' : 'on a plan of this version';
    check(`Use for today on an empty group changes nobody and writes nothing, ${what}`, after.inAll && after.writes === 0 && after.saved === savedWas, JSON.stringify({ ...after, saved: undefined }));
    check(`and says why, ${what}`, (await lp.locator('#notices .notice', { hasText: 'Nights has nobody in it yet. Tick names into it first; nobody was changed.' }).count()) === 1);
    await lp.click('[data-act="tab"][data-tab="plan"]');
  }
}

// The parking map in the slot under the week (part 6). Red exactly where the
// warnings name a spot, the Garage left off, other positions listed, and
// nothing saved by drawing it — even when map.js is missing or throws.
{
  const GATE_NAME = await lp.evaluate(() => ParkingMap.GATE_NAMES[0]);
  const mapView = () => lp.evaluate(() => ({
    red: [...document.querySelectorAll('#planMap .parking-box.parking-red > .parking-title')].map((t) => t.textContent),
    boxes: [...document.querySelectorAll('#planMap .parking-box')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()),
    listed: [...document.querySelectorAll('#planMap .parking-item > .parking-title')].map((t) => t.textContent),
    banner: document.querySelector('#tab-plan .problems')?.innerText || '',
    // The line about the ⓘ buttons is a first open's one notice; any other counts.
    notes: [...document.querySelectorAll('#notices .notice')].filter((n) => !n.innerText.includes('New here? Click any \u24d8')).length,
  }));
  const openWith = async (text) => {
    await lp.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, text);
    await lp.reload({ waitUntil: 'networkidle' });
  };
  await openWith(devPlan);
  check('the parking map sits in the slot after the week', await lp.evaluate(() =>
    document.getElementById('planMap').previousElementSibling?.id === 'planWeek' && !!document.querySelector('#planMap .parking-yard')));
  let v = await mapView();
  check('on the dev fixture, Spot 2 is red, with its round-2 routes and its tag', v.red.join() === 'Spot 2'
    && ['Taken by 2 routes in round 2', 'route 9 · EV 73112', 'route 10 · EV 73140'].every((t) => v.boxes[1].includes(t)), JSON.stringify(v.boxes[1]));
  check(`the positions that are not spots or ${GATE_NAME} are listed, and the Garage is nowhere`,
    ['Port 1', 'Port 2'].every((n) => v.listed.includes(n)) && ![...v.boxes, ...v.listed].some((t) => /Garage/.test(t)), JSON.stringify(v.listed));
  const keptState = await lp.evaluate(() => [JSON.stringify(state), localStorage.getItem('carcoord:v1')].join('\n'));
  await lp.evaluate(() => render());
  check('drawing the map saves nothing', (await lp.evaluate(() => [JSON.stringify(state), localStorage.getItem('carcoord:v1')].join('\n'))) === keptState);

  // Parity with the warnings, round by round.
  const spotAt = (rounds, extra = {}) => layPlan({
    positions: [{ id: 'p1', name: 'Spot 1', multi: false, labelId: '', note: '' }, { id: 'p2', name: 'Garage', multi: true, labelId: '', note: '' }],
    routes: rounds.map(([name, round], i) => ({ id: `r${i}`, name, driver: '', carId: '', positionId: 'p1', round, highlight: false, gapBefore: false })),
    ...extra,
  });
  for (const rounds of [[['1', '2'], ['2', '2']], [['1', ''], ['2', '']], [['1', ' a '], ['2', 'A']], [['1', '1'], ['2', '2']]]) {
    await spotAt(rounds);
    await lp.reload({ waitUntil: 'networkidle' });
    v = await mapView();
    const named = /Spot 1\b.* is taken by/.test(v.banner);
    check(`the map is red exactly where the warnings name the spot: rounds ${rounds.map((r) => JSON.stringify(r[1])).join(' and ')}`,
      named ? v.red.join() === 'Spot 1' : v.red.length === 0, `${v.banner} / ${v.red}`);
  }
  // Many cars: shared on purpose, never red.
  await layPlan({
    positions: [{ id: 'p1', name: 'Spot 1', multi: false, labelId: '', note: '' }, { id: 'p2', name: 'Spot 2', multi: true, labelId: '', note: '' }],
    routes: [['1', 'p2'], ['2', 'p2']].map(([name, positionId], i) => ({ id: `r${i}`, name, driver: '', carId: '', positionId, round: '2', highlight: false, gapBefore: false })),
  });
  await lp.reload({ waitUntil: 'networkidle' });
  v = await mapView();
  check('a Many cars spot with two routes in one round is not red, and lists both', !v.banner && !v.red.length
    && ['route 1', 'route 2', 'Many cars'].every((t) => v.boxes[1].includes(t)), v.boxes[1]);
  // A first run: no notices but the line about the ⓘ buttons, five Free spots, and the
  // gate looking for its name.
  await lp.evaluate(() => localStorage.clear());
  await lp.reload({ waitUntil: 'networkidle' });
  v = await mapView();
  check(`a first run: no notices but the line about the \u24d8 buttons, Spot 1 to Spot 5 Free, and the gate box looking for ${GATE_NAME}`,
    v.notes === 0 && v.boxes.slice(0, 5).every((t) => t.endsWith('Free')) && v.boxes[5].includes(`No position named ${GATE_NAME}`), JSON.stringify(v));
  // A spot renamed on the Positions tab moves to the list, as its hint says.
  await lp.click('[data-act="tab"][data-tab="positions"]');
  check('the Positions tab says how the map finds spots', (await lp.locator('#tab-positions .hint', { hasText: 'finds Spot 1 to Spot 5 and the gate by name' }).count()) === 1);
  await lp.locator('#tab-positions [data-field="name"][value="Spot 3"]').fill('Spot 3b');
  await lp.click('[data-act="tab"][data-tab="plan"]');
  v = await mapView();
  check('a renamed spot is listed, and its box looks for its old name', v.listed.includes('Spot 3b') && v.boxes[2].includes('No position named Spot 3'));

  // Live while typing: the map follows each keystroke, and the focus and the
  // caret stay in the box being typed into.
  await openWith(devPlan);
  const typeInto = async (sel, text) => {
    const box = lp.locator(sel);
    await box.click();
    await box.press('End');
    await box.type(text);
    return lp.evaluate((sel) => { const el = document.activeElement; return el?.matches(sel) && el.selectionStart === el.value.length; }, sel);
  };
  const route = (name, field) => `#tab-plan tbody tr[data-route="${name}"] [data-field="${field}"]`;
  const rid = (n) => lp.evaluate((n) => state.routes.find((r) => r.name === n).id, n);
  let kept = await typeInto(route(await rid('2'), 'name'), 'x');
  check('typing a route name updates its line on the map, focus and caret kept', kept && (await mapView()).boxes[1].includes('route 2x · EL 41033'));
  // Route 1 is alone in Spot 1's round 1, and round 3 is empty there.
  const r1 = await rid('1');
  await lp.locator(route(r1, 'round')).fill('');
  kept = await typeInto(route(r1, 'round'), '3');
  check('a round changed with no clash either side moves the route to its new round', kept && /Round 3 route 1 ·/.test((await mapView()).boxes[0]), (await mapView()).boxes[0]);
  kept = await typeInto('#tab-plan [data-panel="cars"] .rail-row[data-id="car-02"] .rail-name', 'Z');
  check('a registration typed in the rail updates the map', kept && (await mapView()).boxes[1].includes('EL 41033Z'));
  const onPort2 = await lp.evaluate(() => state.routes.find((r) => r.positionId === 'pos-port1')?.id);
  kept = await typeInto(route(onPort2, 'name'), 'q');
  check('typing the name of a route on a listed position updates the list', kept && (await lp.locator('#planMap .parking-item', { hasText: 'route 7q' }).count()) === 1);
  await lp.setViewportSize({ width: 390, height: 844 });
  await lp.evaluate(() => { const b = document.getElementById('parkingDrawing'); b.scrollLeft = 90; b.dispatchEvent(new Event('scroll')); });
  const at = await lp.evaluate(() => document.getElementById('parkingDrawing').scrollLeft);
  await typeInto(route(await rid('2x'), 'name'), 'y');
  check("on a phone, the map's sideways scroll survives a keystroke", at > 0 && (await lp.evaluate(() => document.getElementById('parkingDrawing').scrollLeft)) === at);
  await lp.setViewportSize({ width: 1680, height: 940 });
}
// An index.html cached from before the map: no map.js, and the plan still draws.
for (const [what, setup, says] of [
  ['without the map tag', (ctx) => ctx.route(/\/(index\.html)?(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    route.fulfill({ response: res, body: (await res.text()).replace(/\s*<script src="map\.js[^"]*"><\/script>/, '') });
  }), 'Reload the page to see the parking map.'],
  ['with a map that throws', (ctx) => ctx.route('**/map.js*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript',
    body: "const ParkingMap = { GATE_NAMES: ['Gate'], model() { throw new Error('map broken on purpose'); }, drawing() { return ''; }, others() { return ''; } };" })),
  'The parking map could not be drawn; the plan above is not affected.'],
]) {
  const ctx = await browser.newContext();
  await setup(ctx);
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  pg.on('pageerror', (e) => errs.push(String(e)));
  await pg.goto(base, { waitUntil: 'networkidle' });
  await pg.evaluate((t) => { localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, devPlan);
  await pg.reload({ waitUntil: 'networkidle' });
  const routes = await pg.evaluate(() => [document.querySelectorAll('#tab-plan tbody tr').length, dayRoutes().length]);
  check(`${what}: every route is drawn, and the map says so in words`, routes[0] === routes[1] && routes[0] > 0
    && (await pg.locator('#planMap', { hasText: says }).count()) === 1, JSON.stringify(routes));
  // Typing still reaches the plan, with the map missing or broken.
  const first = pg.locator('#tab-plan tbody tr').first();
  // To the end of the name first: a box focused without a click has its
  // caret at the start.
  await first.locator('[data-field="name"]').press('End');
  await first.locator('[data-field="name"]').type('k');
  await first.locator('[data-field="round"]').fill('3');
  check(`${what}: typing a route name and a round still saves`, await pg.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('carcoord:v1')).routes[0];
    return saved.name.endsWith('k') && saved.round === '3';
  }));
  check(`${what}: no console errors`, !errs.length, errs.join(' | '));
  await ctx.close();
}

// The yard drawn: on a phone it scrolls in its own box and keeps its place
// across a redraw; in print it has no boxes; its new colours have dark values.
{
  await layPlan({ drivers: weekDrivers, driverGroups: weekGroups });
  await lp.setViewportSize({ width: 390, height: 844 });
  await lp.reload({ waitUntil: 'networkidle' });
  const phone = await lp.evaluate(() => {
    const card = document.querySelector('#planMap .parking'), box = document.getElementById('parkingDrawing');
    return { card: card.scrollWidth <= card.clientWidth + 1, box: box.scrollWidth > box.clientWidth };
  });
  check('on a phone, the map scrolls sideways in its own box, not its card', phone.card && phone.box, JSON.stringify(phone));
  await lp.evaluate(() => { const b = document.getElementById('parkingDrawing'); b.scrollLeft = 120; b.dispatchEvent(new Event('scroll')); });
  const left = await lp.evaluate(() => document.getElementById('parkingDrawing').scrollLeft);
  await lp.evaluate(() => { state.routes[0].highlight = !state.routes[0].highlight; render(); });
  check('and keeps its sideways place across a redraw', left > 0 && (await lp.evaluate(() => document.getElementById('parkingDrawing').scrollLeft)) === left);
  await lp.setViewportSize({ width: 1680, height: 940 });
  await lp.emulateMedia({ media: 'print' });
  check('in print the map has no boxes', await lp.evaluate(() => [...document.querySelectorAll('#planMap .parking-box')].every((b) => b.getClientRects().length === 0)));
  await lp.emulateMedia({ media: 'screen' });
  const tokens = await lp.evaluate(() => {
    const read = () => ['--hatch', '--clash-fill'].map((t) => getComputedStyle(document.documentElement).getPropertyValue(t).trim());
    const light = read();
    document.documentElement.dataset.theme = 'dark';
    const dark = read();
    delete document.documentElement.dataset.theme;
    return { light, dark };
  });
  check("the map's own colours have dark values", tokens.light.every((v, i) => v && v !== tokens.dark[i]), JSON.stringify(tokens));
}

// --- under the route list: done ---
check('the layout cases log no console errors', lpErrors.length === 0, lpErrors.join(' | '));
await layCtx.close();

// --- the Drivers tab: usual days, tags and notes ---
// A context of its own, on the dev fixture as imported.
const drvCtx = await browser.newContext();
const dv = await drvCtx.newPage();
const dvErrors = [];
dv.on('console', (m) => m.type() === 'error' && dvErrors.push(m.text()));
dv.on('pageerror', (e) => dvErrors.push(String(e)));
await dv.goto(base, { waitUntil: 'networkidle' });
const dvOpen = async (text) => {
  await dv.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, text);
  await dv.reload({ waitUntil: 'networkidle' });
  await dv.click('[data-act="tab"][data-tab="drivers"]');
};
const dvRow = (name) => dv.locator('#tab-drivers tbody tr', { has: dv.locator(`[data-field="name"][value="${name}"]`) });
// The move-over, on the dev fixture as a 0.2.4 browser holds it: each label
// a driver wears becomes a driver tag of the same name and colour, then the
// ready-made ones; the labels themselves are not touched.
const tagOfDriver = (name) => dv.evaluate((n) => { const d = state.drivers.find((x) => x.name === n); return d && state.driverTags.find((t) => t.id === d.tagId)?.name; }, name);
{
  await dvOpen(devPlan);
  same('the dev fixture moves over to these driver tags, in this order',
    await dv.evaluate(() => state.driverTags.map((t) => `${t.name} ${t.color}`)),
    ['Holiday #1565c0', 'Course #2e7d32', 'Sick #c62828', 'Vacation #00897b', 'Special situation #ef6c00']);
  check('Petter keeps Holiday and Randi keeps Course', (await tagOfDriver('Petter')) === 'Holiday' && (await tagOfDriver('Randi')) === 'Course');
  check('the other drivers wear no tag, and no driver keeps a labelId',
    await dv.evaluate(() => state.drivers.filter((d) => d.tagId).length === 2 && state.drivers.every((d) => !('labelId' in d))));
  same('the labels are as they were', await dv.evaluate(() => state.labels.map(({ id, name, color }) => ({ id, name, color }))), JSON.parse(devPlan).labels);
  check('the move-over is not reported as a repair', (await dv.locator('#notices .notice', { hasText: 'Repaired' }).count()) === 0);
  check('and nothing is written until a change', (await dv.evaluate(() => localStorage.getItem('carcoord:v1'))) === devPlan);
  // One change saves the moved-over plan; loading it again changes nothing.
  await dvRow('Petter').locator('[data-field="note"]').fill('Back Monday');
  const saved = await dv.evaluate(() => localStorage.getItem('carcoord:v1'));
  await dv.reload({ waitUntil: 'networkidle' });
  check('a saved moved-over plan loads back exactly as it was saved',
    JSON.parse(saved).schemaVersion === 7 && (await dv.evaluate(() => JSON.stringify(state))) === saved);
  await dv.evaluate(() => { state.driverTags = state.driverTags.filter((t) => t.name !== 'Sick'); save(); });
  await dv.reload({ waitUntil: 'networkidle' });
  check('and a ready-made tag deleted from it stays deleted', await dv.evaluate(() => !state.driverTags.some((t) => t.name === 'Sick')));
}

// Each delete sweeps its own kind only: the Course label leaves Randi's
// Course driver tag alone, and the Course driver tag comes off Randi.
{
  await dvOpen(devPlan);
  await dv.click('[data-act="tab"][data-tab="labels"]');
  const delLabel = dv.locator('#labelList tbody tr', { has: dv.locator('[data-field="name"][value="Course"]') }).locator('[data-act="del"]');
  await delLabel.click();
  await delLabel.click();
  check('deleting a label leaves the driver wearing a driver tag of that name alone', (await tagOfDriver('Randi')) === 'Course');
  const del = dv.locator('#driverTagList tbody tr', { has: dv.locator('[data-field="name"][value="Course"]') }).locator('[data-act="del"]');
  await del.click();
  await del.click();
  check('deleting a driver tag takes it off the driver wearing it', await dv.evaluate(() => state.drivers.find((d) => d.name === 'Randi').tagId === ''));
  check('after the usual backup', (await dv.evaluate(() => Store.backups()[0].label)) === 'Deleting a driver tag');
  check('and the cars keep their labels', await dv.evaluate(() => state.cars.filter((c) => c.labelId).length === 3));
  await dv.reload({ waitUntil: 'networkidle' });
  check('and no repair notice comes after a reload', (await dv.locator('#notices .notice', { hasText: 'Repaired' }).count()) === 0);
}

// Usual days on each row: pressed exactly where that weekday's first group
// holds the driver.
{
  await dvOpen(devPlan);
  const shown = await dv.evaluate(() => {
    const { byDay } = dayCrews();
    const wrong = [];
    for (const d of state.drivers) {
      for (const day of [1, 2, 3, 4, 5]) {
        const b = document.querySelector(`#tab-drivers [data-act="crew-day"][data-id="${CSS.escape(d.id)}"][data-day="${day}"]`);
        const want = !!byDay.get(day)?.driverIds.includes(d.id);
        if (!b || (b.getAttribute('aria-pressed') === 'true') !== want) wrong.push(`${d.name} ${day}`);
      }
    }
    const count = (day) => document.querySelectorAll(`#tab-drivers [data-act="crew-day"][data-day="${day}"][aria-pressed="true"]`).length;
    return { wrong, tue: count(2), wed: count(3), thu: count(4), tueGroup: byDay.get(2)?.name };
  });
  check("each driver's usual days are pressed where that day's group holds them", !shown.wrong.length, shown.wrong.join(', '));
  check('the fixture: Tirsdagslaget on Tuesday, nobody on Wednesday or Thursday', shown.tueGroup === 'Tirsdagslaget' && shown.tue === 13 && shown.wed === 0 && shown.thu === 0, JSON.stringify(shown));
}

// Usual days write only day groups. The dev fixture, with one driver's id
// twice in Monday crew and a second group named "Mon".
{
  const fx = JSON.parse(devPlan);
  const monCrew = fx.driverGroups.find((g) => g.name === 'Monday crew');
  const twice = monCrew.driverIds.find((id) => id !== 'drv-camilla');
  monCrew.driverIds.push(twice);
  fx.driverGroups.push({ id: 'grp-mon2', name: 'Mon', driverIds: fx.drivers.slice(0, 2).map((d) => d.id) });
  await dvOpen(JSON.stringify(fx));
  // The plan as this build reads it (the fixture is an older shape, which the
  // first save writes as this build's).
  const before = await dv.evaluate(() => JSON.parse(JSON.stringify(state)));
  const monWas = await dv.evaluate(() => JSON.stringify(state.driverGroups.find((g) => g.id === 'grp-mon2').driverIds));
  const availWas = await dv.evaluate(() => state.drivers.map((d) => d.available).join());
  const day = (who, d) => `#tab-drivers [data-act="crew-day"][data-id="${who}"][data-day="${d}"]`;
  const groups = () => dv.evaluate(() => state.driverGroups.map((g) => ({ name: g.name, ids: g.driverIds })));
  const tuesdayCol = () => dv.evaluate(() => [...document.querySelectorAll('#planWeek .week-col[data-day="2"] li')].map((l) => l.textContent));
  await dv.click(day('drv-camilla', 2));
  let g = await groups();
  check('ticking Tue puts Camilla in Tirsdagslaget, and makes no Tuesday group', g.find((x) => x.name === 'Tirsdagslaget').ids.includes('drv-camilla') && !g.some((x) => x.name === 'Tuesday'));
  await dv.click('[data-act="tab"][data-tab="plan"]');
  check("and the week's Tuesday lists her", (await tuesdayCol()).includes('Camilla'));
  await dv.click('[data-act="tab"][data-tab="drivers"]');
  await dv.click(day('drv-camilla', 2));
  await dv.click('[data-act="tab"][data-tab="plan"]');
  check('unticking Tue takes her out of both', !(await groups()).find((x) => x.name === 'Tirsdagslaget').ids.includes('drv-camilla') && !(await tuesdayCol()).includes('Camilla'));
  await dv.click('[data-act="tab"][data-tab="drivers"]');
  const countWas = (await groups()).length;
  await dv.click(day('drv-camilla', 3));
  g = await groups();
  check('ticking Wed adds one group, Wednesday, at the end, with only her', g.length === countWas + 1 && g.at(-1).name === 'Wednesday' && g.at(-1).ids.join() === 'drv-camilla');
  await dv.click(day('drv-camilla', 3));
  g = await groups();
  check('unticking Wed leaves that group in place, empty', g.length === countWas + 1 && g.at(-1).name === 'Wednesday' && g.at(-1).ids.length === 0);
  await dv.click(day(twice, 1));
  check('one click on Mon takes out every copy of a duplicated driver', !(await groups()).find((x) => x.name === 'Monday crew').ids.includes(twice));
  check('the second Monday group is never touched', (await dv.evaluate(() => JSON.stringify(state.driverGroups.find((g) => g.id === 'grp-mon2').driverIds))) === monWas);
  check('and nobody is set in or away', (await dv.evaluate(() => state.drivers.map((d) => d.available).join())) === availWas);
  const after = await dv.evaluate(() => JSON.parse(localStorage.getItem('carcoord:v1')));
  const rest = (p) => JSON.stringify({ ...p, driverGroups: undefined, date: undefined });
  check('the saved plan differs only in its day groups', rest(after) === rest(before));
  check('and every driver still has exactly its own five fields', after.drivers.every((d) => Object.keys(d).sort().join() === 'available,id,name,note,tagId'));
  await dv.focus(day('drv-camilla', 4));
  await dv.keyboard.press('Enter');
  check("a day pressed from the keyboard keeps the focus on the same driver's same day", await dv.evaluate(() =>
    document.activeElement?.matches('[data-act="crew-day"][data-id="drv-camilla"][data-day="4"]')));
  // Thursday's group now holds only Camilla. Untick her: the group is empty,
  // its column under the day plan has no Load, and its Use for today changes
  // nobody and writes nothing.
  await dv.focus(day('drv-camilla', 4));
  await dv.keyboard.press('Enter');
  const savedNow = await dv.evaluate(() => localStorage.getItem('carcoord:v1'));
  await dv.click('[data-act="tab"][data-tab="plan"]');
  check("an emptied weekday's column has no Load", (await dv.locator('#planWeek .week-col[data-day="4"] [data-act="apply-group"]').count()) === 0);
  await dv.click('[data-act="tab"][data-tab="drivers"]');
  await dv.locator('#tab-drivers .group', { has: dv.locator('[data-field="name"][value="Thursday"]') }).locator('[data-act="apply-group"]').click();
  check('and its Use for today changes nobody, says why, and writes nothing',
    (await dv.evaluate(() => state.drivers.map((d) => d.available).join())) === availWas
    && (await dv.evaluate(() => localStorage.getItem('carcoord:v1'))) === savedNow
    && (await dv.locator('#notices .notice', { hasText: 'Thursday has nobody in it yet' }).count()) === 1);
}

// A Tag and a Note on each driver: only that driver's two fields change, a
// tag never sets anyone away, and both survive a reload and go in Export.
{
  await dvOpen(devPlan);
  const others = () => dv.evaluate(() => JSON.stringify(state.drivers.filter((d) => d.id !== 'drv-camilla')));
  const othersWas = await others();
  await dvRow('Camilla').locator('.chip', { hasText: 'Holiday' }).click();
  await dvRow('Camilla').locator('[data-field="note"]').fill('Back Thursday');
  const cam = await dv.evaluate(() => state.drivers.find((d) => d.id === 'drv-camilla'));
  check("a driver's tag and note are set, and they stay in", (await tagOfDriver('Camilla')) === 'Holiday' && cam.note === 'Back Thursday' && cam.available === true, JSON.stringify(cam));
  check('and no other driver changes', (await others()) === othersWas);
  await dv.click('[data-act="tab"][data-tab="plan"]');
  check('the rail still has her in', await dv.evaluate(() => !document.querySelector('#tab-plan [data-panel="drivers"] .rail-row[data-id="drv-camilla"]').classList.contains('away')));
  await dv.reload({ waitUntil: 'networkidle' });
  await dv.click('[data-act="tab"][data-tab="drivers"]');
  check('both survive a reload', (await dvRow('Camilla').locator('.chip.on').innerText()) === 'Holiday'
    && (await dvRow('Camilla').locator('[data-field="note"]').inputValue()) === 'Back Thursday');
  await dv.click('[data-act="tab"][data-tab="data"]');
  const [dl] = await Promise.all([dv.waitForEvent('download'), dv.click('[data-act="export"]')]);
  const expPlan = JSON.parse(await readFile(await dl.path(), 'utf8'));
  const exp = expPlan.drivers.find((d) => d.id === 'drv-camilla');
  check('and both go in Export', expPlan.driverTags.find((t) => t.id === exp.tagId)?.name === 'Holiday' && exp.note === 'Back Thursday');
}

// Share codes carry no driver tags or notes. The receiving browser keeps its
// own on the drivers it has, and a driver it gains arrives with neither.
{
  await dvOpen(devPlan);
  const code = await dv.evaluate(async () => {
    state.drivers.forEach((d, i) => { d.note = `Note ${i}`; d.tagId = state.driverTags[0].id; });
    return Share.encode(state, 'all');
  });
  const rows = await dv.evaluate(async (c) => (await Share.decode(c)).share.dr.map((r) => r.length), code);
  check('an everything code sends each driver as a name and in or away, and nothing more', rows.length > 0 && rows.every((n) => n === 2), JSON.stringify(rows));
  const rxCtx = await browser.newContext();
  const rx = await rxCtx.newPage();
  const rxErrors = [];
  rx.on('console', (m) => m.type() === 'error' && rxErrors.push(m.text()));
  await rx.goto(base, { waitUntil: 'networkidle' });
  await rx.evaluate(() => {
    localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION);
    localStorage.setItem('carcoord:v1', JSON.stringify({ schemaVersion: 5, date: nextWorkingDay(), labels: [{ id: 'RX', name: 'Here only', color: '#1565c0', onSheet: false }], cars: [], positions: [], routes: [], driverGroups: [], templates: [],
      drivers: [{ id: 'rx-cam', name: 'Camilla', available: true, labelId: 'RX', note: 'Kept here' }] }));
  });
  await rx.reload({ waitUntil: 'networkidle' });
  await rx.click('[data-act="tab"][data-tab="data"]');
  await readCode(rx, code);
  await rx.check('#shareDlg input[value="all"]');
  await rx.click('[data-act="share-apply"]');
  const got = await rx.evaluate(() => {
    const cam = state.drivers.find((d) => d.name === 'Camilla');
    return { cam, camTag: state.driverTags.find((t) => t.id === cam.tagId)?.name, gained: state.drivers.find((d) => d.name !== 'Camilla') };
  });
  check('the receiving browser keeps its own tag and note on a driver it had', got.camTag === 'Here only' && got.cam.note === 'Kept here', JSON.stringify(got.cam));
  await rx.click('[data-act="tab"][data-tab="drivers"]');
  const gainedRow = rx.locator('#tab-drivers tbody tr', { has: rx.locator(`[data-field="name"][value="${got.gained.name}"]`) });
  check('and a driver it gains shows an empty note, with OK lit', (await gainedRow.locator('[data-field="note"]').inputValue()) === ''
    && (await gainedRow.locator('.chip.on').innerText()) === 'OK');
  check('the receiving browser logs no console errors', !rxErrors.length, rxErrors.join(' | '));
  await rxCtx.close();
}

// The words on the tab match the row: no phrase the old day row used, and
// no "today" (who is in belongs to the plan's day).
{
  await dvOpen(devPlan);
  const words = await dv.evaluate(() => {
    const tab = document.getElementById('tab-drivers');
    return [tab.innerText, ...[...tab.querySelectorAll('[title]')].map((e) => e.title)].join('\n');
  });
  const stale = ['button beside the day plan', 'under the week', 'In today', 'in today'].filter((p) => words.includes(p));
  check('the Drivers tab says nothing the old day row said, and no "in today"', !stale.length, stale.join(', '));
  check("its hint says what a usual day does, and that a tag never sets anyone Away",
    words.includes("Tick a driver's usual days to put them in that day's group under Day groups.") && words.includes('A tag or a note never sets anyone Away.'));
  check('and that its tags are the Driver tags, apart from the car labels, with Special situation\'s details in the note',
    words.includes('The tags are the Driver tags on the Labels tab, apart from the car labels; for Special situation, put the details in the note.'));
  await dv.click('[data-act="tab"][data-tab="labels"]');
  const labelWords = await dv.locator('#tab-labels').innerText();
  check('the Labels tab no longer says its labels are buttons on drivers',
    !labelWords.includes('cars, positions and drivers') && labelWords.includes('Drivers have tags of their own, under Driver tags below.'));
}

// The wider row at the Windows app's smallest windows, on the dev fixture:
// the page never scrolls sideways, and the note box keeps 120px.
{
  await dvOpen(devPlan);
  for (const width of [900, 1024]) {
    await dv.setViewportSize({ width, height: 700 });
    const fit = await dv.evaluate(() => {
      const tab = document.getElementById('tab-drivers'), table = tab.querySelector('table.grid');
      return {
        page: document.documentElement.scrollWidth <= innerWidth + 1,
        note: Math.round(tab.querySelector('tbody tr [data-field="note"]').getBoundingClientRect().width),
        over: Math.round(table.getBoundingClientRect().right - tab.getBoundingClientRect().right),
        row: Math.round(tab.querySelector('tbody tr').getBoundingClientRect().height),
      };
    });
    check(`at ${width}, the Drivers tab never scrolls the page sideways, and the note box keeps 120px (table overhang ${fit.over}px, row ${fit.row}px)`,
      fit.page && fit.note >= 120, JSON.stringify(fit));
  }
  await dv.setViewportSize({ width: 1280, height: 720 });
}

// --- the Drivers tab: done ---
check('the Drivers tab cases log no console errors', dvErrors.length === 0, dvErrors.join(' | '));
await drvCtx.close();

// --- right-click menus ---
// A context of its own, on the dev fixture as imported. Waits are short: a
// menu that never opens shows as FAIL lines, not a run that stops here.
const cmCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
const cm = await cmCtx.newPage();
cm.setDefaultTimeout(5000);
const cmErrors = [];
cm.on('console', (m) => m.type() === 'error' && cmErrors.push(m.text()));
cm.on('pageerror', (e) => cmErrors.push(String(e)));
await cm.goto(base, { waitUntil: 'networkidle' });
// After every right-click, window.__native says whether the browser's own
// menu was left to open: the page's menu calls preventDefault.
const cmOpen = async (text = devPlan) => {
  await cm.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, text);
  await cm.reload({ waitUntil: 'networkidle' });
  await cm.evaluate(() => { window.addEventListener('contextmenu', (e) => { window.__native = !e.defaultPrevented; }); });
};
const cmMenu = cm.locator('#ctxMenu');
const cmRoute = (name) => cm.locator('#tab-plan tr[data-route]', { has: cm.locator(`[data-field="name"][value="${name}"]`) });
const cmStored = () => cm.evaluate(() => localStorage.getItem('carcoord:v1'));
const cmNative = () => cm.evaluate(() => window.__native);
const cmEntries = () => cmMenu.locator('[role="menuitem"]').evaluateAll((els) => els.map((el) => el.querySelector('span').textContent));
const cmRight = async (loc, modifiers = []) => { await loc.scrollIntoViewIfNeeded(); await loc.click({ button: 'right', modifiers }); };
const cmFlags = async (id) => cm.evaluate((n) => { const r = state.routes.find((x) => x.name === n); return r && { highlight: r.highlight, gapBefore: r.gapBefore }; }, id);

// The layer, opened with the mouse, on a route's Mark cell.
{
  await cmOpen();
  const before = await cmStored();
  const mark = cmRoute('7').locator('[data-field="highlight"]');
  await cmRight(mark);
  check('a right-click on a route\'s Mark opens the page\'s menu, not the browser\'s', await cmMenu.isVisible() && (await cmNative()) === false);
  same('with the route\'s two toggles first', (await cmEntries()).slice(0, 2), ['Mark pink on the printout', 'Add a blank line above']);
  check('named for its route', (await cmMenu.getAttribute('aria-label')) === 'Actions for Route 7');
  check('the menu is absolute, never fixed', (await cmMenu.evaluate((m) => getComputedStyle(m).position)) === 'absolute');
  await cm.locator('.rail-saved').click();
  check('a press outside shuts it', await cmMenu.isHidden());
  check('and opening and shutting it saved nothing', (await cmStored()) === before);

  await cmRight(mark);
  await cmMenu.locator('[role="menuitem"]').nth(0).click();
  check('Mark pink on the printout marks the route, and shuts the menu', (await cmFlags('7'))?.highlight === true && await cmMenu.isHidden());
  await cmRight(mark);
  same('the toggle then says what it will do', (await cmEntries())[0], 'Remove the pink mark');
  await cmMenu.locator('[role="menuitem"]').nth(1).click();
  check('Add a blank line above puts the gap in', (await cmFlags('7'))?.gapBefore === true && await cmMenu.isHidden());

  // A text box in a row opens the row's menu (owner, 2026-09-30); the
  // browser's own stays with text selected in it, with Shift, and in other
  // kinds of box.
  await cmRight(cmRoute('7').locator('[data-field="name"]'));
  check('a right-click in a route\'s name box opens the route\'s menu', (await cmNative()) === false && await cmMenu.isVisible()
    && (await cmMenu.locator('.ctx-head').textContent()) === 'Route 7');
  await cm.keyboard.press('Escape');
  await cmRight(cmRoute('7').locator('[data-field="driver"]'));
  check('and so does its driver box', (await cmNative()) === false && await cmMenu.isVisible()
    && (await cmMenu.locator('.ctx-head').textContent()) === 'Route 7');
  await cm.keyboard.press('Escape');
  await cmRoute('7').locator('[data-field="name"]').evaluate((i) => { i.focus(); i.setSelectionRange(0, i.value.length); });
  await cmRoute('7').locator('[data-field="name"]').dispatchEvent('contextmenu', { button: 2 });
  check('with text selected in it, the browser\'s menu stays, for copying', (await cmNative()) === true && await cmMenu.isHidden());
  await cmRight(mark, ['Shift']);
  check('so does Shift+right-click on Mark', (await cmNative()) === true && await cmMenu.isHidden());
  await cmRight(cm.locator('#date'));
  check('and on the date box', (await cmNative()) === true && await cmMenu.isHidden());
  await cmRoute('7').locator('td.warntext').evaluate((td) => { const i = document.createElement('input'); i.type = 'time'; i.id = 'cmTime'; td.appendChild(i); });
  await cmRight(cm.locator('#cmTime'));
  check('and on a kind of box the page has never had, inside a route row', (await cmNative()) === true && await cmMenu.isHidden());

  // An open picker or tag menu shuts: a right-click fires neither a click nor
  // a left press, so neither would on its own.
  await cmRoute('7').locator('select[data-field="carId"]').click();
  const picked = await cm.locator('#picker').isVisible();
  await cmRight(mark);
  check('an open car grid shuts when the menu opens', picked && await cm.locator('#picker').isHidden() && await cmMenu.isVisible());
  await cm.locator('.rail-saved').click();
  await cm.locator('#tab-plan .rail-row[data-drag="car"] [data-act="tag"]').first().click();
  const tagged = await cm.locator('#tagMenu').isVisible();
  await cmRight(mark);
  check('and so does an open tag menu', tagged && await cm.locator('#tagMenu').isHidden() && await cmMenu.isVisible());

  // A wheel shuts it; so does changing tab (a click with no press behind it,
  // so the press rule is not what shuts it).
  await cm.mouse.move(20, 300);
  await cm.mouse.wheel(0, 120);
  // mouse.wheel returns before the page has handled the event.
  await cmMenu.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  check('a wheel over the page shuts it', await cmMenu.isHidden());
  await cmRight(mark);
  await cm.locator('[data-act="tab"][data-tab="cars"]').dispatchEvent('click');
  check('a change of tab shuts it', await cmMenu.isHidden());
  await cm.locator('[data-act="tab"][data-tab="plan"]').dispatchEvent('click');

  // Never cut off: near the bottom right of a wide screen, and on a phone.
  for (const [width, height] of [[1366, 768], [390, 844]]) {
    await cm.setViewportSize({ width, height });
    const last = cm.locator('#tab-plan tr[data-route]').last().locator('[data-field="highlight"]');
    await last.evaluate((el) => el.scrollIntoView({ block: 'end', inline: 'end' }));
    await last.click({ button: 'right' });
    const cut = await cutOff('#ctxMenu', cm);
    check(`at ${width}, the menu opened near the bottom right is never cut off`, await cmMenu.isVisible() && !cut.length, cut.join(', '));
    await cm.keyboard.press('Escape').catch(() => {});
    await cm.locator('.rail-saved').click();
  }
  await cm.setViewportSize({ width: 1366, height: 768 });
}

// The keyboard: Shift+F10 and the Menu key open the same menu against the
// focused control, on its first entry; Escape and a choice hand the focus back.
{
  await cmOpen();
  const mark = cmRoute('7').locator('[data-field="highlight"]');
  const cmFocused = () => cm.evaluate(() => {
    const f = document.activeElement;
    if (f === document.body) return 'body';
    if (f.id === 'ctxMenu') return 'menu:itself';
    if (f.closest('#ctxMenu')) return `menu:${f.querySelector('span').textContent}`;
    return `${f.dataset.id || f.id}:${f.dataset.field || f.dataset.act || ''}`;
  });
  await mark.focus();
  await cm.keyboard.press('Shift+F10');
  check('Shift+F10 on a focused Mark opens the menu on its first entry', await cmMenu.isVisible() && (await cmFocused()) === 'menu:Mark pink on the printout', await cmFocused());
  // Over the enabled entries only, whatever the menu holds by now.
  const enabled = (await cmMenu.locator('[role="menuitem"]:not([aria-disabled])').evaluateAll((els) => els.map((el) => `menu:${el.querySelector('span').textContent}`)));
  const walk = [];
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowDown', 'End', 'Home']) {
    await cm.keyboard.press(key);
    walk.push(await cmFocused());
  }
  same('the arrows wrap, and Home and End go to the ends', walk,
    [enabled[1], enabled[0], enabled[enabled.length - 1], enabled[0], enabled[enabled.length - 1], enabled[0]]);
  await cm.keyboard.press('Escape');
  check('Escape shuts it and puts the focus back on Mark', await cmMenu.isHidden() && (await cmFocused()) === 'rt-07:highlight', await cmFocused());

  await cm.keyboard.press('ContextMenu');
  check('the Menu key opens it too, on its first entry', await cmMenu.isVisible() && (await cmFocused()) === 'menu:Mark pink on the printout', await cmFocused());
  await cm.keyboard.press('Enter');
  check('Enter on the first entry marks the route and shuts the menu', (await cmFlags('7'))?.highlight === true && await cmMenu.isHidden());
  check('with the focus back on Mark', (await cmFocused()) === 'rt-07:highlight', await cmFocused());

  await cm.keyboard.press('Shift+F10');
  await cm.keyboard.press('Tab');
  check('Tab shuts it too, and the focus goes back to Mark', await cmMenu.isHidden() && (await cmFocused()) === 'rt-07:highlight', await cmFocused());

  // A mouse open starts on the menu itself, and hands nothing back.
  await cmRight(mark);
  check('a mouse open focuses the menu itself', (await cmFocused()) === 'menu:itself', await cmFocused());
  const y = await cm.evaluate(() => scrollY);
  await cm.keyboard.press('PageDown');
  await cm.keyboard.press(' ');
  check('PageDown and Space do not scroll the page under an open menu', (await cm.evaluate(() => scrollY)) === y && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
  check('and Escape after a mouse open shuts it without taking the focus anywhere', await cmMenu.isHidden() && !(await cmFocused()).startsWith('rt-07'), await cmFocused());
}

// Delete from the menu: the ✕'s own act, confirm key and backup. Two clicks,
// or Enter twice from a keyboard open; nothing else deletes.
{
  const cmHas = (id) => cm.evaluate((x) => state.routes.some((r) => r.id === x), id);
  // Its own backup, or the Start of day one when the plan has not changed
  // since it was taken (a backup the same as the newest is not taken twice).
  const cmBackedUp = (label, id) => cm.evaluate(([l, x]) => Store.backups().some((b) => (b.label === l || b.label === 'Start of day') && JSON.parse(b.json).routes.some((r) => r.id === x)), [label, id]);
  const cmDel = cmMenu.locator('[data-act="del"]');
  const cmDelText = () => cmDel.locator('span').textContent();

  await cmOpen();
  const x2 = cmRoute('2').locator('[data-act="del"]');
  await cmRight(x2);
  same('Delete route comes last, with what is on the route under it', await cmDel.locator('small').textContent(), 'Bjørn, EL 41033, Spot 2/1');
  await cmDel.click();
  check('one click on Delete route arms it and leaves the menu open on Sure?', await cmMenu.isVisible() && (await cmDelText()) === 'Sure? Click again');
  check('with nothing armed holding the focus', await cm.evaluate(() => !document.activeElement.classList.contains('armed')));
  check('and the row\'s ✕ says Sure? as well', (await x2.textContent()).trim() === 'Sure?');
  await cmDel.click();
  check('the second click deletes the route and shuts the menu', !(await cmHas('rt-02')) && await cmMenu.isHidden());
  check('after a "Deleting a route" backup that still holds it', await cmBackedUp('Deleting a route', 'rt-02'));

  // From the keyboard: Enter twice.
  await cmOpen();
  await cmRoute('6').locator('[data-act="del"]').focus();
  await cm.keyboard.press('Shift+F10');
  await cm.keyboard.press('End');
  await cm.keyboard.press('Enter');
  const armedKeyed = await cm.evaluate(() => document.activeElement.classList.contains('armed') && !!document.activeElement.closest('#ctxMenu'));
  await cm.keyboard.press('Enter');
  check('Enter twice from a keyboard open deletes, the focus staying on the armed entry between', armedKeyed && !(await cmHas('rt-06')) && await cmBackedUp('Deleting a route', 'rt-06'));

  // None of the single-key paths deletes.
  await cmOpen();
  await cmRight(cmRoute('4').locator('[data-act="del"]'));
  await cmDel.click();
  await cm.keyboard.press(' ');
  check('armed with the mouse, a Space pressed next deletes nothing', await cmHas('rt-04'));
  await cm.keyboard.press('Escape');
  check('and Escape disarms it', await cmMenu.isHidden() && (await cm.evaluate(() => armed)) === null);

  await cmOpen();
  const x5 = cmRoute('5').locator('[data-act="del"]');
  await x5.focus();
  await cm.keyboard.press('Shift+F10');
  await cm.keyboard.press('End');
  await cm.keyboard.press('Enter');
  await cm.keyboard.press('Escape');
  const backOnX = await cm.evaluate(() => document.activeElement.dataset.act === 'del' && document.activeElement.dataset.id === 'rt-05');
  await cm.keyboard.press('Enter');
  check('Shift+F10 on the ✕, End, Enter, Escape, Enter deletes nothing', backOnX && await cmHas('rt-05'));

  await cmOpen();
  await cmRoute('8').locator('[data-act="del"]').focus();
  await cm.keyboard.press('Shift+F10');
  await cm.keyboard.press('End');
  await cm.keyboard.down('Enter');
  await cm.keyboard.down('Enter');
  await cm.keyboard.up('Enter');
  check('a held Enter arms Delete route and does not confirm it', await cmHas('rt-08'));

  // A redraw puts every list's scroll back, which fires scroll events: the
  // menu stays open through them.
  await cmOpen();
  await cm.evaluate(() => {
    const list = document.querySelector('#tab-plan [data-keep-scroll="drivers"]');
    if (list) list.scrollTop = 120;
    const table = document.querySelector('#tab-plan [data-keep-scroll="table"]');
    if (table) table.scrollLeft = 40;
  });
  await cm.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await cmRight(cmRoute('9').locator('select[data-field="positionId"]'));
  await cmDel.click();
  check('with the rail list and the table scrolled, one click leaves the menu open on Sure?', await cmMenu.isVisible() && (await cmDelText()) === 'Sure? Click again');

  // The confirming click lands where the first one did: the entry's box holds
  // the first click's point after arming and after the disarm.
  for (const [width, height] of [[1366, 768], [390, 844]]) {
    await cm.setViewportSize({ width, height });
    await cmOpen();
    const x = cm.locator('#tab-plan tr[data-route]').last().locator('[data-act="del"]');
    await x.evaluate((el) => el.scrollIntoView({ block: 'end', inline: 'end' }));
    await x.click({ button: 'right' });
    const b = await cmDel.boundingBox();
    const pt = b && { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const holds = async () => { const r = await cmDel.boundingBox(); return !!r && !!pt && pt.x >= r.x && pt.x <= r.x + r.width && pt.y >= r.y && pt.y <= r.y + r.height; };
    if (pt) await cm.mouse.click(pt.x, pt.y);
    const armedHolds = await holds() && (await cmDelText()) === 'Sure? Click again';
    await cm.waitForTimeout(3300);
    const disarmedHolds = await holds() && (await cmDelText()) === 'Delete route';
    check(`at ${width}, the armed entry still holds the first click's point, and so does the disarmed one after 3 s`, armedHolds && disarmedHolds);
    check(`at ${width}, one click and 3.3 s change nothing`, await cmHas('rt-hau2'));
  }
  await cm.setViewportSize({ width: 1366, height: 768 });
}

// Insert route above and below: a blank route beside the one clicked, every
// gap left where it was, and the caret in the new name box.
{
  await cmOpen();
  const cmPlan = () => cm.evaluate(() => state.routes.map((r) => ({ id: r.id, name: r.name, gap: r.gapBefore })));
  const was = await cmPlan();
  await cmRight(cmRoute('HAU 1').locator('[data-field="highlight"]'));
  await cmMenu.locator('[data-act="insert-route"][data-where="above"]').click();
  const above = await cmPlan();
  const at = was.findIndex((r) => r.name === 'HAU 1');
  const fresh = above[at];
  check('Insert route above puts a blank route directly above the clicked row', above.length === was.length + 1 && above[at + 1].name === 'HAU 1' && fresh.name === '' && !was.some((r) => r.id === fresh.id));
  same('and every gap stays where it was, the clicked row\'s included', above.filter((r) => r.id !== fresh.id), was);
  check('the new route has no gap of its own', fresh.gap === false);
  check('the caret is in the new route\'s name box', await cm.evaluate((id) => document.activeElement.dataset.id === id && document.activeElement.dataset.field === 'name', fresh.id));
  same('the new route has exactly a new route\'s fields', await cm.evaluate((id) => Object.keys(state.routes.find((r) => r.id === id)).sort(), fresh.id), await cm.evaluate(() => Object.keys(newRoute('')).sort()));

  await cmRight(cmRoute('3').locator('[data-field="highlight"]'));
  await cmMenu.locator('[data-act="insert-route"][data-where="below"]').click();
  const below = await cmPlan();
  const three = above.findIndex((r) => r.name === '3');
  check('Insert route below puts it directly under the clicked row', below.length === above.length + 1 && below[three].name === '3' && below[three + 1].name === '' && !above.some((r) => r.id === below[three + 1].id));
  same('with every gap where it was', below.filter((r) => r.id !== below[three + 1].id), above);
}

// Clear one route: two clicks blank its driver, car, position, round and mark
// after a backup; its name, its gap, the other routes and the date stay.
{
  await cmOpen();
  const cmState = () => cm.evaluate(() => JSON.parse(JSON.stringify({ date: openDay, routes: state.routes })));
  const was = await cmState();
  await cmRight(cmRoute('3').locator('[data-field="highlight"]'));
  const clear = cmMenu.locator('[data-act="clear-route"]');
  same('Clear says what it costs', await clear.locator('small').textContent(), 'Route 3 only. The pink mark goes too.');
  await clear.click();
  same('one click alone changes nothing', await cmState(), was);
  check('and leaves the menu open on Sure?', await cmMenu.isVisible() && (await clear.locator('span').textContent()) === 'Sure? Click again');
  await clear.click();
  const now = await cmState();
  const r3 = now.routes.find((r) => r.id === 'rt-03');
  const w3 = was.routes.find((r) => r.id === 'rt-03');
  same('the second click empties route 3\'s driver, car, position, round and mark', [r3.driver, r3.carId, r3.positionId, r3.round, r3.highlight], ['', '', '', '', false]);
  check('and keeps its name and its gap', r3.name === w3.name && r3.gapBefore === w3.gapBefore);
  same('the other routes are untouched', now.routes.filter((r) => r.id !== 'rt-03'), was.routes.filter((r) => r.id !== 'rt-03'));
  check('and so is the date', now.date === was.date);
  check('after a "Clearing route 3" backup that still holds what was on it', await cm.evaluate(() => Store.backups().some((b) => (b.label === 'Clearing route 3' || b.label === 'Start of day')
    && JSON.parse(b.json).routes.some((r) => r.id === 'rt-03' && r.driver === 'Camilla' && r.highlight === true))));

  // Nothing on it: the entry is there, but disabled, and does nothing.
  await cmRight(cmRoute('3').locator('[data-field="highlight"]'));
  const off = cmMenu.locator('[role="menuitem"][aria-disabled]', { hasText: 'Clear driver, car, position and round' });
  check('on a route with nothing on it, Clear is disabled and carries no act', (await off.count()) === 1 && (await off.getAttribute('data-act')) === null);
  await cm.keyboard.press('Escape');
}

// Go to, from a route's car or position: that tab, with the box focused and
// clear of the top bar, and nothing saved.
{
  await cmOpen();
  const before = await cmStored();
  const reg = await cm.evaluate(() => state.cars.find((c) => c.id === 'car-07').reg);
  await cmRight(cmRoute('7').locator('select[data-field="carId"]'));
  same('a right-click on a route\'s car lists Go to that car first', (await cmEntries())[0], `Go to ${reg} on the Cars tab`);
  await cmMenu.locator('[data-act="go"]').click();
  const landed = await cm.evaluate(() => {
    const f = document.activeElement;
    const bar = document.querySelector('.topbar').getBoundingClientRect().bottom;
    return { tab: tab, on: f.closest('section.tab')?.id, id: f.dataset.id, field: f.dataset.field, clear: f.getBoundingClientRect().top >= bar };
  });
  same('choosing it shows the Cars tab with that reg box focused, clear of the top bar', landed, { tab: 'cars', on: 'tab-cars', id: 'car-07', field: 'reg', clear: true });
  check('with the menu shut, and nothing saved', await cmMenu.isHidden() && (await cmStored()) === before);

  await cm.locator('[data-act="tab"][data-tab="plan"]').click();
  await cmRight(cmRoute('7').locator('select[data-field="positionId"]'));
  same('a route\'s position lists Go to that position first', (await cmEntries())[0], 'Go to Port 1 on the Positions tab');
  check('then its own entries, and the free spots to move to', (await cmEntries()).includes('Take Port 1 off route 7')
    && (await cmEntries()).includes('Status: OK ›')
    && (await cmEntries()).includes('Allow many cars') && (await cmMenu.locator('[data-act="move-pos"]').count()) > 0);
  await cmMenu.locator('[data-act="go"]').click();
  check('and it lands in that position\'s name box', await cm.evaluate(() => tab === 'positions' && document.activeElement.dataset.id === 'pos-port1' && document.activeElement.dataset.field === 'name'));
  await cm.locator('[data-act="tab"][data-tab="plan"]').click();
  await cmRight(cmRoute('7').locator('[data-field="highlight"]'));
  check('anywhere else on the row, there is no Go to', (await cmMenu.locator('[data-act="go"]').count()) === 0);
  await cm.keyboard.press('Escape');
}

// A route's car and driver: their status and tag, the same list their own
// tabs' menus open (owner, 2026-10-01).
{
  await cmOpen();
  const reg = await cm.evaluate(() => state.cars.find((c) => c.id === 'car-07').reg);
  await cmRight(cmRoute('7').locator('select[data-field="carId"]'));
  same('a right-click on a route\'s car offers its status, after Go to', (await cmEntries()).slice(0, 2), [`Go to ${reg} on the Cars tab`, 'Status: OK ›']);
  await cm.keyboard.press('Escape');
  await cmRight(cmRoute('7').locator('[data-field="driver"]'));
  same('a right-click on a route\'s driver offers the driver\'s tag first', (await cmEntries())[0], 'Tag: No tag ›');
  await cmMenu.locator('[data-act="ctx-view"]').click();
  const subOpen = await cm.locator('#ctxSub').isVisible().catch(() => false);
  const layer = subOpen ? cm.locator('#ctxSub') : cmMenu;
  same('which lists No tag and every driver tag, No tag ticked', await layer.locator('[data-act="setLabel"] span').allTextContents(),
    await cm.evaluate(() => ['✓ No tag', ...state.driverTags.map((t) => t.name)]));
  await layer.locator('[data-act="setLabel"]', { hasText: 'Sick' }).click();
  check('choosing Sick tags that driver, and saves it', await cm.evaluate(() => {
    const d = state.drivers.find((x) => x.name === 'Guro');
    const saved = JSON.parse(localStorage.getItem('carcoord:v1')).drivers.find((x) => x.name === 'Guro');
    return byId(state.driverTags, d.tagId)?.name === 'Sick' && saved.tagId === d.tagId;
  }));
  await cmRight(cmRoute('7').locator('[data-field="driver"]'));
  check('and the menu then says it', (await cmEntries())[0] === 'Tag: Sick ›');
  await cm.keyboard.press('Escape');
  await cmRoute('7').locator('[data-field="driver"]').fill('Nobody Listed');
  await cm.keyboard.press('Escape');
  await cmRight(cmRoute('7').locator('[data-field="driver"]'));
  check('a name on no roster has no tag to offer', !(await cmEntries()).some((x) => x.startsWith('Tag:')));
  await cm.keyboard.press('Escape');
}

// The menus from the keyboard and a click on an opened submenu, and the armed
// "Sure?" on small buttons (review, 2026-10-01).
{
  await cmOpen();
  await cm.setViewportSize({ width: 1280, height: 560 });
  const name = cm.locator('#tab-plan [data-panel="drivers"] .rail-row').first().locator('.rail-name');
  await name.focus();
  await cm.keyboard.press('Shift+F10');
  await cm.keyboard.press('ArrowDown');
  check('the keyboard\'s place in a menu is a ring, not only a tint', await cm.evaluate(() => getComputedStyle(document.activeElement).outlineStyle === 'solid'));
  await cm.keyboard.press('End');
  check('End in a menu that scrolls shows the entry it lands on', await cm.evaluate(() => {
    const menu = document.getElementById('ctxMenu').getBoundingClientRect(), item = document.activeElement.getBoundingClientRect();
    return document.activeElement.closest('#ctxMenu') && item.top >= menu.top - 1 && item.bottom <= menu.bottom + 1;
  }));
  await cm.keyboard.press('Escape');
  await cm.setViewportSize({ width: 1600, height: 940 });
  // Resting on a submenu entry opens it; a click on it then keeps it open.
  await cmRight(cmRoute('7').locator('select[data-field="carId"]'));
  const status = cmMenu.locator('[data-act="ctx-view"]').first();
  await status.hover();
  await cm.waitForTimeout(250);
  await status.click();
  check('a click on the entry whose submenu resting just opened keeps it open', await cm.locator('#ctxSub').isVisible().catch(() => false));
  await cm.keyboard.press('Escape');
  await cm.keyboard.press('Escape');
  const del = cm.locator('#planTemplates .tpl-head').first().locator('[data-act="del"]');
  await del.click();
  check('an armed ✕ on a template card reads white on red', await del.evaluate((b) => b.textContent === 'Sure?' && getComputedStyle(b).color === 'rgb(255, 255, 255)'));
  await cm.keyboard.press('Escape');
}

// The rail's rows: a driver's and a car's menus, opened from anywhere on the
// row but its name box.
{
  await cmOpen();
  const cmRail = (kind, id) => cm.locator(`#tab-plan .rail-row[data-drag="${kind}"][data-id="${id}"]`);
  await cmRight(cmRail('driver', 'drv-anders').locator('.assign'));
  same('a rail driver\'s badge opens that driver\'s menu', await cmEntries(), ['Set away', 'Tag: No tag ›', 'Tag…', 'Go to route 1', 'Go to Anders on the Drivers tab', 'Take off route 1',
    '✓ Works Mondays', '✓ Works Tuesdays', 'Works Wednesdays', 'Works Thursdays', 'Works Fridays', 'Delete driver']);
  same('its delete says what it costs', await cmMenu.locator('[data-act="del"] small').textContent(),
    await cm.evaluate(() => { const n = state.driverGroups.filter((g) => g.driverIds.includes('drv-anders')).length; return `${n ? `Taken out of ${n} day group${n === 1 ? '' : 's'}` : 'In no day group'}. Routes keep the name.`; }));
  await cm.keyboard.press('Escape');
  await cmRight(cmRail('driver', 'drv-anders').locator('.rail-name'));
  check('the rail\'s name box opens the row\'s menu', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
  check('and the rail\'s ✕ reads Delete, not Remove', (await cmRail('driver', 'drv-anders').locator('[data-act="del"]').getAttribute('title')) === 'Delete Anders');

  await cmRight(cmRail('driver', 'drv-anders').locator('.assign'));
  await cmMenu.locator('[data-act="toggle"]').click();
  check('Set away flips the rail row\'s tick', await cm.evaluate(() => state.drivers.find((d) => d.id === 'drv-anders').available === false)
    && (await cmRail('driver', 'drv-anders').locator('[data-act="toggle"]').textContent()).trim() === '↺');
  await cmRight(cmRail('driver', 'drv-anders').locator('.assign'));
  same('and then offers Bring back in', (await cmEntries())[0], 'Bring back in');
  await cm.keyboard.press('Escape');

  // Tag…: the tag menu, at the row's own tag button, and no tag chosen.
  await cmRight(cmRail('driver', 'drv-guro').locator('.assign'));
  await cmMenu.locator('[data-act="tag"]').click();
  check('Tag… opens the tag menu at that row\'s tag button, and shuts this one', await cm.locator('#tagMenu').isVisible()
    && (await cm.locator('#tagMenu').getAttribute('data-for')) === 'driver:drv-guro' && await cmMenu.isHidden());
  await cm.keyboard.press('Escape');
  // Down to Tag… by its words: the Tag submenu (0.12.0) sits between it and
  // Set away, and a fixed count of presses would land on whatever is there.
  const tagWas = await cm.evaluate(() => state.drivers.find((d) => d.id === 'drv-guro').tagId);
  await cmRail('driver', 'drv-guro').locator('[data-act="tag"]').focus();
  await cm.keyboard.press('Shift+F10');
  const onEntry = () => cm.evaluate(() => document.activeElement?.querySelector('span')?.textContent);
  for (let k = 0; k < 6 && (await onEntry()) !== 'Tag\u2026'; k++) await cm.keyboard.press('ArrowDown');
  await cm.keyboard.press('Enter');
  check('Enter on Tag… opens the tag menu without choosing a tag', await cm.locator('#tagMenu').isVisible() && await cmMenu.isHidden()
    && (await cm.evaluate(() => state.drivers.find((d) => d.id === 'drv-guro').tagId)) === tagWas);
  await cm.keyboard.press('Escape');

  // Go to route 7: the focus in that route's driver box.
  await cmRight(cmRail('driver', 'drv-guro').locator('.assign'));
  await cmMenu.locator('[data-act="go"]', { hasText: 'Go to route 7' }).click();
  check('Go to route 7 puts the focus in that route\'s driver box', await cm.evaluate(() => document.activeElement.dataset.kind === 'route' && document.activeElement.dataset.id === 'rt-07' && document.activeElement.dataset.field === 'driver'));

  // A car: its cost line counts routes and templates.
  const cost = await cm.evaluate(() => {
    const t = state.templates.filter((x) => x.routes.some((r) => r.carId === 'car-07')).length;
    return t ? `On route 7 and in ${t} template${t === 1 ? '' : 's'}` : 'On route 7';
  });
  await cmRight(cmRail('car', 'car-07').locator('.assign'));
  const reg7 = await cm.evaluate(() => state.cars.find((c) => c.id === 'car-07').reg);
  same('a rail car\'s menu', await cmEntries(), ['Status: OK ›', 'Tag…', 'Go to route 7', `Go to ${reg7} on the Cars tab`, 'Take off route 7', 'Delete car']);
  same('and its delete counts routes and templates', await cmMenu.locator('[data-act="del"] small').textContent(), cost);
  await cm.keyboard.press('Escape');

  // A blank-named route reads "Route -"; a car on three routes gets one line.
  await cm.evaluate(() => { const r = state.routes.find((x) => x.id === 'rt-14'); r.name = ''; r.carId = 'car-02'; save(); render(); });
  await cmRight(cmRail('car', 'car-02').locator('.assign'));
  check('a route with no name reads "route -"', (await cmEntries()).includes('Go to route -'), JSON.stringify(await cmEntries()));
  await cm.keyboard.press('Escape');
  await cm.evaluate(() => { state.routes.find((x) => x.id === 'rt-14').carId = 'car-01'; save(); render(); });
  await cmRight(cmRail('car', 'car-01').locator('.assign'));
  const three = cmMenu.locator('[role="menuitem"][aria-disabled]', { hasText: 'On 3 routes' });
  check('a car on 3 routes shows one disabled "On 3 routes" line and no Go to or Take off route', (await three.count()) === 1
    && !(await cmEntries()).some((t) => t.startsWith('Go to route') || t.startsWith('Take off')));
  await cm.keyboard.press('Escape');

  // With the drivers list scrolled, one click on Delete driver stays on Sure?.
  await cmOpen();
  await cm.evaluate(() => { const l = document.querySelector('#tab-plan [data-keep-scroll="drivers"]'); if (l) l.scrollTop = 200; });
  await cm.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const low = cm.locator('#tab-plan .rail-row[data-drag="driver"]').nth(14);
  await cmRight(low.locator('.grip'));
  await cmMenu.locator('[data-act="del"]').click();
  check('with the drivers list scrolled, one click on Delete driver leaves the menu open on Sure?', await cmMenu.isVisible()
    && (await cmMenu.locator('[data-act="del"] span').textContent()) === 'Sure? Click again');
  await cm.keyboard.press('Escape');
}

// Take off route N: one field on one route, only while it still holds the item.
{
  await cmOpen();
  const cmRoutes = () => cm.evaluate(() => JSON.parse(JSON.stringify(state.routes)));
  const cmRail8 = (kind, id) => cm.locator(`#tab-plan .rail-row[data-drag="${kind}"][data-id="${id}"] .assign`);
  const was = await cmRoutes();
  await cmRight(cmRail8('car', 'car-07'));
  await cmMenu.locator('[data-act="take-off"]', { hasText: 'Take off route 7' }).click();
  const now = await cmRoutes();
  check('Take off route 7 on a rail car empties route 7\'s car', now.find((r) => r.id === 'rt-07').carId === '' && await cmMenu.isHidden());
  same('and changes nothing else', now.map((r) => (r.id === 'rt-07' ? { ...r, carId: 'car-07' } : r)), was);
  check('with no notice, on the Day plan', (await cm.locator('#notices .notice', { hasText: 'Took ' }).count()) === 0);

  // A driver: only the route the entry names, though another is written
  // with the same name in other letters.
  await cm.evaluate(() => { state.routes.find((r) => r.id === 'rt-14').driver = 'ANDERS'; save(); render(); });
  await cmRight(cmRail8('driver', 'drv-anders'));
  same('a driver written on two routes gets a Take off for each', (await cmEntries()).filter((t) => t.startsWith('Take off')), ['Take off route 1', 'Take off route 14']);
  await cmMenu.locator('[data-act="take-off"]', { hasText: 'Take off route 1' }).first().click();
  same('Take off route 1 clears only route 1\'s driver', await cm.evaluate(() => ['rt-01', 'rt-14'].map((id) => state.routes.find((r) => r.id === id).driver)), ['', 'ANDERS']);

  // An entry left open while its route changed changes nothing.
  await cmRight(cmRail8('car', 'car-01'));
  await cm.evaluate(() => { state.routes.find((r) => r.id === 'rt-12').carId = 'car-05'; });
  await cmMenu.locator('[data-act="take-off"]', { hasText: 'Take off route 12' }).click();
  check('an entry left open while its route changed changes nothing', (await cm.evaluate(() => state.routes.find((r) => r.id === 'rt-12').carId)) === 'car-05');
}

// The rail menus' own entries (owner, 2026-09-30): a free route, a car's
// status, a driver's usual days, and the way to the driver's row.
{
  await cmOpen();
  const cmRailRow = (kind, id) => cm.locator(`#tab-plan .rail-row[data-drag="${kind}"][data-id="${id}"]`);
  const freeRoutes = await cm.evaluate(() => state.routes.filter((r) => !r.carId).map((r) => `Put on route ${r.name.trim() || '-'}`).slice(0, 4));
  await cmRight(cmRailRow('car', 'car-16').locator('.grip'));
  same('a car on no route offers the routes with no car', (await cmEntries()).filter((x) => x.startsWith('Put on')), freeRoutes);
  const first = freeRoutes[0].replace('Put on route ', '');
  await cmMenu.locator('[data-act="put-on"]').first().click();
  check('Put on route puts the car there, as a drop would', (await cm.evaluate((n) => state.routes.find((r) => r.name === n).carId, first)) === 'car-16' && await cmMenu.isHidden());
  await cmRight(cmRailRow('car', 'car-16').locator('.grip'));
  await cmMenu.locator('[data-act="ctx-view"]').click();
  // Beside the menu where there is room, in its place where there is not.
  const subOpen = await cm.locator('#ctxSub').isVisible().catch(() => false);
  const listed = subOpen ? await cm.locator('#ctxSub [role="menuitem"] span').allTextContents() : (await cmEntries()).filter((x) => x !== '‹ Back');
  same('Status: OK › lists OK and every label, OK ticked', listed, await cm.evaluate(() => ['✓ OK', ...state.labels.map((l) => l.name)]));
  check('and the menu stays open while it does', await cmMenu.isVisible());
  if (subOpen) {
    const [m, s] = [await cmMenu.boundingBox(), await cm.locator('#ctxSub').boundingBox()];
    check('the submenu opens beside the menu, not over it', s.x >= m.x + m.width - 4 || s.x + s.width <= m.x + 4);
  }
  await (subOpen ? cm.locator('#ctxSub') : cmMenu).locator('[data-act="setLabel"]', { hasText: 'Workshop' }).click();
  check('a status entry sets the car\'s label', await cm.evaluate(() => byId(state.labels, state.cars.find((c) => c.id === 'car-16').labelId)?.name === 'Workshop'));
  await cmRight(cmRailRow('car', 'car-16').locator('.grip'));
  check('and the menu then says it', (await cmEntries())[0] === 'Status: Workshop ›');
  await cmMenu.locator('[data-act="ctx-view"]').click();
  await cm.keyboard.press('Escape');
  check('Escape in the status list goes back to the menu, not out of it', await cmMenu.isVisible() && (await cmEntries())[0] === 'Status: Workshop ›');
  await cm.keyboard.press('Escape');
  await cmRight(cmRailRow('driver', 'drv-anders').locator('.grip'));
  await cmMenu.locator('[data-act="crew-day"]', { hasText: 'Works Wednesdays' }).click();
  check('Works Wednesdays puts the driver in Wednesday\'s crew', await cm.evaluate(() => dayCrews().byDay.get(3)?.driverIds.includes('drv-anders') === true));
  await cmRight(cmRailRow('driver', 'drv-anders').locator('.grip'));
  await cmMenu.locator('[data-act="crew-day"]', { hasText: 'Works Mondays' }).click();
  check('and ✓ Works Mondays takes them out of Monday\'s', await cm.evaluate(() => !dayCrews().byDay.get(1).driverIds.includes('drv-anders')));
  await cmRight(cmRailRow('driver', 'drv-anders').locator('.grip'));
  await cmMenu.locator('[data-act="go"]', { hasText: 'on the Drivers tab' }).click();
  check('Go to Anders on the Drivers tab lands on the name box there', await cm.evaluate(() => tab === 'drivers'
    && !!document.activeElement?.matches('#tab-drivers [data-id="drv-anders"][data-field="name"]')));
}

// The Drivers tab's rows: the rail driver's menu without Tag….
{
  await cmOpen();
  await cm.click('[data-act="tab"][data-tab="drivers"]');
  const cmDrv = (name) => cm.locator('#tab-drivers tbody tr', { has: cm.locator(`[data-field="name"][value="${name}"]`) });
  await cmRight(cmDrv('Guro').locator('.assign'));
  same('a roster row opens the driver\'s menu, with its tag and no Tag…', await cmEntries(), ['Set away', 'Tag: No tag ›', 'Go to route 7', 'Take off route 7', 'Delete driver']);
  await cmMenu.locator('[data-act="toggle"]').click();
  check('Set away works from the Drivers tab', await cm.evaluate(() => state.drivers.find((d) => d.id === 'drv-guro').available === false));
  await cmRight(cmDrv('Guro').locator('.assign'));
  await cmMenu.locator('[data-act="go"]').click();
  check('Go to route 7 switches to the Day plan, in that route\'s driver box', await cm.evaluate(() => tab === 'plan' && document.activeElement.dataset.id === 'rt-07' && document.activeElement.dataset.field === 'driver'));
  await cm.click('[data-act="tab"][data-tab="drivers"]');
  await cmRight(cmDrv('Guro').locator('.assign'));
  await cmMenu.locator('[data-act="take-off"]').click();
  check('Take off route 7 empties that route\'s driver', (await cm.evaluate(() => state.routes.find((r) => r.id === 'rt-07').driver)) === '');
  check('and says so, away from the Day plan', (await cm.locator('#notices .notice', { hasText: 'Took Guro off route 7.' }).count()) === 1);
  await cmRight(cmDrv('Guro').locator('[data-act="toggle"]'));
  const del = cmMenu.locator('[data-act="del"]');
  await del.click();
  await del.click();
  check('Delete driver deletes with two clicks, after the usual backup', !(await cm.evaluate(() => state.drivers.some((d) => d.id === 'drv-guro')))
    && (await cm.evaluate(() => Store.backups()[0].label)) === 'Deleting a driver');
  await cmRight(cmDrv('Anders').locator('[data-field="name"]'));
  check('a roster name box opens the row\'s menu', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
  await cmRight(cmDrv('Anders').locator('[data-field="note"]'));
  check('and so does its note box', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
}

// The Cars, Positions and Labels tabs' rows, opened from the row's buttons.
{
  await cmOpen();
  const cmTabRow = (tabName, field, value) => cm.locator(`#tab-${tabName} tbody tr`, { has: cm.locator(`[data-field="${field}"][value="${value}"]`) });
  const reg7 = await cm.evaluate(() => state.cars.find((c) => c.id === 'car-07').reg);

  await cm.click('[data-act="tab"][data-tab="cars"]');
  const car = cmTabRow('cars', 'reg', reg7);
  await cmRight(car.locator('[data-act="up"]'));
  same('a Cars tab row opens the car\'s menu, with its status, no Tag… and no jump to its own tab', await cmEntries(), ['Status: OK ›', 'Go to route 7', 'Take off route 7', 'Delete car']);
  await cmMenu.locator('[data-act="take-off"]').click();
  check('its Take off empties route 7\'s car and says so', (await cm.evaluate(() => state.routes.find((r) => r.id === 'rt-07').carId)) === ''
    && (await cm.locator('#notices .notice', { hasText: `Took ${reg7} off route 7.` }).count()) === 1);
  await cmRight(car.locator('[data-field="reg"]'));
  check('the reg box opens the row\'s menu', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
  await cmRight(car.locator('[data-field="note"]'));
  check('and so does the car\'s note box', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');

  await cm.click('[data-act="tab"][data-tab="positions"]');
  const port = cmTabRow('positions', 'name', 'Port 1');
  await cmRight(port.locator('[data-act="del"]'));
  same('a Positions tab row opens the position\'s menu', await cmEntries(),
    ['Allow many cars', 'Go to route 7', 'Go to route HAU 2', 'Take off route 7', 'Take off route HAU 2', 'Delete position']);
  const posCost = await cm.evaluate(() => {
    const t = state.templates.filter((x) => x.routes.some((r) => r.positionId === 'pos-port1')).length;
    return `Used by 2 routes${t ? ` and ${t} template${t === 1 ? '' : 's'}` : ''}`;
  });
  same('its delete counts routes and templates', await cmMenu.locator('[data-act="del"] small').textContent(), posCost);
  await cmMenu.locator('[data-act="toggle"]').click();
  check('Allow many cars ticks the row\'s Many cars', await cm.evaluate(() => state.positions.find((p) => p.id === 'pos-port1').multi === true)
    && await port.locator('[data-field="multi"]').isChecked());
  await cmRight(port.locator('[data-field="multi"]'));
  same('a right-click on the Many cars tick opens the menu too, now offering to stop', (await cmEntries())[0], 'Stop allowing many cars');
  await cm.keyboard.press('Escape');
  await cmRight(port.locator('[data-field="name"]'));
  check('the position\'s name box opens the row\'s menu', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');

  await cm.click('[data-act="tab"][data-tab="labels"]');
  const course = cm.locator('#labelList tbody tr', { has: cm.locator('[data-field="name"][value="Course"]') });
  await cmRight(course.locator('[data-act="down"]'));
  same('a Labels tab row opens the label\'s menu, the printout tick above its delete', await cmEntries(), ['Show on the printout', 'Delete label']);
  const labelCost = await cm.evaluate(() => {
    const n = (list, word) => { const k = list.filter((x) => x.labelId === 'lbl-course').length; return k ? [k, `${k} ${word}${k === 1 ? '' : 's'}`] : null; };
    const bits = [n(state.cars, 'car'), n(state.positions, 'position'), n(state.drivers, 'driver')].filter(Boolean);
    const total = bits.reduce((s, [k]) => s + k, 0);
    const words = bits.map(([, w]) => w);
    const list = words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
    return total ? `${list} ${total === 1 ? 'has' : 'have'} it` : 'Nothing has it';
  });
  same('its delete counts the cars and positions wearing it', await cmMenu.locator('[data-act="del"] small').textContent(), labelCost);
  check('and never the drivers, who wear driver tags', !/driver/.test(await cmMenu.locator('[data-act="del"] small').textContent()));
  await cmMenu.locator('[data-act="toggle"]').click();
  check('Show on the printout ticks the label\'s printout box', await cm.evaluate(() => state.labels.find((l) => l.id === 'lbl-course').onSheet === true)
    && await course.locator('[data-field="onSheet"]').isChecked());
  await cmRight(course.locator('[data-field="name"]'));
  check('the label\'s name box opens the row\'s menu', (await cmNative()) === false && await cmMenu.isVisible());
  await cm.keyboard.press('Escape');
  await cmRight(course.locator('[data-field="color"]'));
  check('and so does its colour box', (await cmNative()) === true && await cmMenu.isHidden());
  // A driver tag's row: only its delete, counting the drivers wearing it.
  const courseTag = cm.locator('#driverTagList tbody tr', { has: cm.locator('[data-field="name"][value="Course"]') });
  await cmRight(courseTag.locator('[data-act="down"]'));
  same('a Driver tags row opens the tag\'s menu: its delete only', await cmEntries(), ['Delete driver tag']);
  const tagCost = await cm.evaluate(() => {
    const id = state.driverTags.find((t) => t.name === 'Course').id;
    const k = state.drivers.filter((d) => d.tagId === id).length;
    return k ? `${k} driver${k === 1 ? '' : 's'} ${k === 1 ? 'has' : 'have'} it` : 'No driver has it';
  });
  same('its delete counts the drivers wearing it', await cmMenu.locator('[data-act="del"] small').textContent(), tagCost);
  check('and there is one', tagCost === '1 driver has it', tagCost);
  await cm.keyboard.press('Escape');
  await cm.click('[data-act="tab"][data-tab="plan"]');
}

// A template card: Load… only asks; Show contents opens it;
// the open table opens the same menu.
{
  await cmOpen();
  const before = await cmStored();
  const card = cm.locator('#tab-plan .tpl', { has: cm.locator('[data-act="ask-template"][data-id="tpl-weekday"]') });
  await cmRight(card.locator('[data-act="peek-template"]'));
  same('a template card opens the template\'s menu', await cmEntries(), ['Load…', 'Show contents', 'Save the plan into it', 'Delete template']);
  check('and never offers to load it outright', (await cmMenu.locator('[data-act="load-template"]').count()) === 0);
  await cmMenu.locator('[data-act="ask-template"]').click();
  check('Load… raises the same question as the card\'s Load', (await cm.locator('#notices [data-act="load-template"][data-id="tpl-weekday"]').count()) === 1);
  check('and saves nothing', (await cmStored()) === before);
  await cmRight(card.locator('.tpl-name'));
  check('its name opens the same menu', await cmMenu.isVisible() && (await cmEntries())[1] === 'Show contents');
  await cmMenu.locator('[data-act="peek-template"]').click();
  check('Show contents opens the table beside the card', await cm.locator('#tplPeek .tpl-table').isVisible() && await cmMenu.isHidden());
  await cmRight(card.locator('.tpl-name'));
  same('and the card\'s menu now offers to hide it', await cmEntries(), ['Load…', 'Hide contents', 'Save the plan into it', 'Delete template']);
  await cmMenu.locator('[data-act="peek-template"]').click();
  check('which it does', await cm.locator('#tplPeek').isHidden());
  // An empty weekday template: nothing to load or show, as on its card.
  const monday = cm.locator('#tab-plan .tpl', { has: cm.locator('[data-act="resave-template"][data-id="tpl-weekday-1"]') });
  await cmRight(monday.locator('.tpl-name'));
  same("an empty template's menu offers Save and Delete only", await cmEntries(), ['Save the plan into it', 'Delete template']);
  same('and its Save says what it becomes', await cmMenu.locator('[data-act="resave-template"] small').textContent(),
    `It holds nothing yet; it becomes the plan's ${await cm.evaluate(() => dayRoutes().length)} routes`);
  await cm.keyboard.press('Escape');
}

// Update a template from the plan: two clicks, by id, after a backup; its id,
// name and weekday stay.
{
  await cmOpen();
  const cmTpl = (id) => cm.evaluate((x) => JSON.parse(JSON.stringify(state.templates.find((t) => t.id === x) || null)), id);
  const cmCard = (id) => cm.locator('#tab-plan .tpl', { has: cm.locator(`[data-act="resave-template"][data-id="${id}"]`) });
  const plan = await cm.evaluate(() => dayRoutes().map((r) => ({ name: r.name, driver: r.driver, carId: r.carId, positionId: r.positionId, round: r.round, highlight: r.highlight, gapBefore: r.gapBefore })));
  const sat = await cmTpl('tpl-saturday');
  await cmRight(cmCard('tpl-saturday').locator('.tpl-name'));
  const replace = cmMenu.locator('[data-act="resave-template"]');
  same('Save the plan into it says what it costs', await replace.locator('small').textContent(), `Its ${sat.routes.length} routes become the plan's ${plan.length}`);
  await replace.click();
  same('one click alone changes nothing', await cmTpl('tpl-saturday'), sat);
  await replace.click();
  const now = await cmTpl('tpl-saturday');
  same('two clicks put the plan\'s routes in the template', now.routes, plan);
  check('and keep its id, name and weekday', now.id === sat.id && now.name === sat.name && now.weekday === sat.weekday);
  check('after an "Updating the Saturday template from the plan" backup holding what it was', await cm.evaluate((n) => Store.backups().some((b) => (b.label === 'Updating the Saturday template from the plan' || b.label === 'Start of day')
    && JSON.parse(b.json).templates.find((t) => t.id === 'tpl-saturday').routes.length === n), sat.routes.length));

  // Two templates with the same folded name: the one clicked is replaced.
  await cmOpen();
  await cm.evaluate(() => { state.templates.push({ id: 'tpl-sat2', name: 'SATURDAY', weekday: '', routes: [] }); save(); render(); });
  const first = await cmTpl('tpl-saturday');
  await cmRight(cmCard('tpl-sat2').locator('.tpl-name'));
  await replace.click();
  await replace.click();
  check('with two templates of the same name, the one clicked is the one replaced', (await cmTpl('tpl-sat2')).routes.length === plan.length
    && JSON.stringify(await cmTpl('tpl-saturday')) === JSON.stringify(first));
}

// --- the ⓘ buttons and their bubbles ---
// On the dev fixture, so the parts that show only with data are there: the
// warnings box, the week, the driver and car tables.
{
  const ibCtx = await browser.newContext();
  const ib = await ibCtx.newPage();
  const ibErrors = [];
  ib.on('console', (m) => m.type() === 'error' && ibErrors.push(m.text()));
  ib.on('pageerror', (e) => ibErrors.push(String(e)));
  await ib.goto(base, { waitUntil: 'networkidle' });
  await ib.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:v1', t); }, devPlan);
  await ib.reload({ waitUntil: 'networkidle' });
  const TABS = ['plan', 'drivers', 'cars', 'positions', 'labels', 'data', 'preview'];
  const shown = async () => ib.evaluate(() => [...document.querySelectorAll('.info-btn')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => b.dataset.info));
  const byTab = {};
  for (const t of TABS) { await ib.click(`[data-act="tab"][data-tab="${t}"]`); byTab[t] = await shown(); }
  console.log(`       the ⓘ keys by tab: ${JSON.stringify(byTab)}`);
  const all = Object.values(byTab).flat();
  const keys = await ib.evaluate(() => Object.keys(HELP));
  same('every text in help.js has exactly one visible ⓘ, on its tab', [...all].sort(), [...keys].sort());
  check('and every one has a title and words', await ib.evaluate(() => Object.values(HELP).every((h) => h.title.trim() && h.text.trim())));
  check('no ⓘ is inside anything that acts, so none can reach a save', await ib.evaluate(() => [...document.querySelectorAll('.info-btn')].every((b) => !b.closest('[data-act]'))));
  const savedWas = await ib.evaluate(() => [localStorage.getItem('carcoord:v1'), localStorage.getItem('carcoord:backups')].join('\n'));

  // Every ⓘ opens its own words beside itself, inside the window, at every width.
  for (const width of [1680, 1280, 900, 390]) {
    await ib.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const wrong = [];
    for (const t of TABS) {
      await ib.click(`[data-act="tab"][data-tab="${t}"]`);
      for (const key of byTab[t]) {
        const btn = ib.locator(`.info-btn[data-info="${key}"]`);
        await btn.evaluate((b) => b.scrollIntoView({ block: 'center', inline: 'center' }));
        // The page may already be wider than a phone (the print preview's
        // sheet is); the bubble must not make it any wider.
        const pageWidth = await ib.evaluate(() => Math.max(document.documentElement.scrollWidth, window.innerWidth));
        await btn.click();
        const got = await ib.evaluate(([key, pageWidth]) => {
          const layer = document.getElementById('infoBubble');
          const a = document.querySelector(`.info-btn[data-info="${key}"]`).getBoundingClientRect();
          const m = layer.getBoundingClientRect();
          const vw = document.documentElement.clientWidth, vh = window.innerHeight;
          return {
            open: !layer.hidden && document.getElementById('infoTitle').textContent === HELP[key].title && layer.querySelector('p').textContent === HELP[key].text,
            inside: m.left >= -0.5 && m.right <= vw + 0.5 && m.top >= -0.5 && m.bottom <= vh + 0.5,
            beside: Math.abs(m.top - a.bottom) <= 4 || Math.abs(m.bottom - a.top) <= 4,
            wide: document.documentElement.scrollWidth <= pageWidth + 1,
          };
        }, [key, pageWidth]);
        const bad = Object.entries(got).filter(([, v]) => !v).map(([k]) => k);
        if (bad.length) wrong.push(`${key}: ${bad.join('/')}`);
        await ib.keyboard.press('Escape');
      }
    }
    same(`at ${width}, every ⓘ opens its own words beside itself, inside the window`, wrong, []);
  }
  await ib.setViewportSize({ width: 1280, height: 900 });
  await ib.click('[data-act="tab"][data-tab="plan"]');
  await ib.evaluate(() => window.scrollTo(0, 0));

  // One at a time; the same ⓘ again shuts it; a press outside shuts it.
  await ib.click('.info-btn[data-info="plan-routes"]');
  await ib.click('.info-btn[data-info="plan-drivers"]');
  check('another ⓘ swaps the bubble: one at a time', (await ib.locator('#infoBubble').count()) === 1
    && (await ib.locator('#infoTitle').textContent()) === 'The Drivers panel'
    && await ib.evaluate(() => [...document.querySelectorAll('.info-btn[aria-expanded="true"]')].map((b) => b.dataset.info).join() === 'plan-drivers'));
  await ib.click('.info-btn[data-info="plan-drivers"]');
  check('the same ⓘ again shuts it', await ib.locator('#infoBubble').isHidden());
  await ib.click('.info-btn[data-info="plan-date"]');
  await ib.click('#tab-plan .plan-table thead');
  check('a press outside it shuts it', await ib.locator('#infoBubble').isHidden());
  await ib.click('.info-btn[data-info="plan-date"]');
  await ib.click('#infoBubble p');
  check('a press inside it does not', await ib.locator('#infoBubble').isVisible());
  await ib.click('#infoBubble [data-info-close]');
  check('and its ✕ does', await ib.locator('#infoBubble').isHidden());
  await ib.click('.info-btn[data-info="plan-date"]');
  await ib.click('[data-act="tab"][data-tab="cars"]');
  check('another tab shuts it', await ib.locator('#infoBubble').isHidden());
  await ib.click('[data-act="tab"][data-tab="plan"]');

  // The keyboard: Enter opens it with the focus in it, Escape hands the focus
  // back, and Tab from inside goes on from the ⓘ.
  await ib.locator('.info-btn[data-info="plan-date"]').focus();
  await ib.keyboard.press('Enter');
  check('Enter on an ⓘ opens its bubble with the focus in it', await ib.evaluate(() => document.activeElement?.id === 'infoBubble'));
  await ib.keyboard.press('Escape');
  check('Escape shuts it and hands the focus back to its ⓘ', await ib.locator('#infoBubble').isHidden()
    && await ib.evaluate(() => document.activeElement?.dataset.info === 'plan-date'));
  await ib.keyboard.press('Enter');
  await ib.keyboard.press('Tab');
  check('Tab through it goes on past its ⓘ and shuts it', await ib.locator('#infoBubble').isHidden()
    && await ib.evaluate(() => document.activeElement?.dataset.act === 'date-step'));
  await ib.locator('.info-btn[data-info="plan-date"]').focus();
  await ib.keyboard.press('Enter');
  await ib.locator('#tab-plan tbody tr').first().locator('[data-field="name"]').focus();
  check('the focus going anywhere else shuts it', await ib.locator('#infoBubble').isHidden());

  // Right-click menus and the bubble never stand together.
  await ib.click('.info-btn[data-info="plan-routes"]');
  await ib.locator('#tab-plan tbody tr').first().locator('[data-act="toggle"][data-field="highlight"]').click({ button: 'right' });
  check('a right-click menu shuts the bubble', await ib.locator('#infoBubble').isHidden() && await ib.locator('#ctxMenu').isVisible());
  await ib.keyboard.press('Escape');

  // Never printed.
  await ib.click('.info-btn[data-info="plan-routes"]');
  await ib.emulateMedia({ media: 'print' });
  check('an open bubble is not printed', await ib.evaluate(() => getComputedStyle(document.getElementById('infoBubble')).display === 'none'
    && [...document.querySelectorAll('.info-btn')].every((b) => b.getBoundingClientRect().width === 0)));
  await ib.emulateMedia({ media: null });
  await ib.keyboard.press('Escape');

  check('none of it wrote the plan or the backups', (await ib.evaluate(() => [localStorage.getItem('carcoord:v1'), localStorage.getItem('carcoord:backups')].join('\n'))) === savedWas);
  check('the ⓘ cases log no console errors', ibErrors.length === 0, ibErrors.join(' | '));
  await ibCtx.close();

  // An index.html from before help.js: no ⓘ and no line about them, and the
  // app runs.
  const oldCtx = await browser.newContext();
  await oldCtx.route('**/help.js*', (r) => r.fulfill({ status: 404, body: '' }));
  const op = await oldCtx.newPage();
  const opErrors = [];
  op.on('pageerror', (e) => opErrors.push(String(e)));
  await op.goto(base, { waitUntil: 'networkidle' });
  check('without help.js: no ⓘ, no line about them, and the plan is drawn', (await op.locator('.info-btn').count()) === 0
    && !(await op.locator('#notices').innerText()).includes('ⓘ') && (await op.locator('#tab-plan tbody tr').count()) > 0 && !opErrors.length, opErrors.join(' | '));
  await oldCtx.close();
}

// --- right-click menus: done ---
check('the right-click menu cases log no console errors', cmErrors.length === 0, cmErrors.join(' | '));
await cmCtx.close();

// --- dated plans, the day strip, car types and the lift-truck warning (0.19.0) ---
// The fixture as shipped, on a clock of Saturday 19 December 2026: Monday
// 21/12 and Tuesday 22/12 have plans of their own, and the plan's own date
// (Monday) opens.
{
  const devRaw = await readFile(new URL('./fixtures/dev-data.json', import.meta.url), 'utf8');
  const dc = await browser.newContext({ timezoneId: 'Europe/Oslo' });
  const dp = await dc.newPage();
  const dErrors = [];
  dp.on('console', (m) => m.type() === 'error' && dErrors.push(m.text()));
  dp.on('pageerror', (e) => dErrors.push(String(e)));
  await dp.clock.setFixedTime(new Date('2026-12-19T09:00:00+01:00'));
  await dp.goto(base, { waitUntil: 'networkidle' });
  await dp.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:pref:infoHint', 'done'); localStorage.setItem('carcoord:v1', t); }, devRaw);
  await dp.reload({ waitUntil: 'networkidle' });
  const cards = () => dp.locator('#dayStrip .day-card').evaluateAll((els) => els.map((e) => ({
    day: e.dataset.day, on: e.classList.contains('on'), today: e.classList.contains('today'), weekend: e.classList.contains('weekend'),
    token: !!e.querySelector('.day-token'), chip: e.querySelector('.day-chip')?.textContent || '', label: e.getAttribute('aria-label'), pressed: e.getAttribute('aria-pressed'),
  })));
  const rows = () => dp.locator('#tab-plan tbody tr[data-route]').count();
  const firstDriver = () => dp.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').inputValue();
  let c = await cards();
  same('the day strip shows today and the six days after it', c.map((x) => x.day), ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
  check('it sits beside the day\'s heading', await dp.evaluate(() => document.querySelector('.date-row #dateHead + #dayStrip') !== null));
  check('every card is a button with a label saying the day and whether it is pre-planned', await dp.locator('#dayStrip .day-card').evaluateAll((els) => els.every((e) => e.tagName === 'BUTTON'))
    && c[2].label === 'Monday 21/12, pre-planned' && c[4].label === 'Wednesday 23/12, nothing planned yet' && c[0].label === 'Saturday 19/12, today, nothing planned yet', JSON.stringify(c.map((x) => x.label)));
  check('today is underlined with its chip, the weekend dimmed', c[0].today && c[0].chip === 'Today' && c[0].weekend && c[1].weekend && !c[2].weekend && c.filter((x) => x.today).length === 1);
  same('the open day is the plan\'s own date, in hi-vis', c.filter((x) => x.on).map((x) => `${x.day}:${x.pressed}`), ['2026-12-21:true']);
  check('the open day\'s card is hi-vis', await dp.locator('#dayStrip .day-card.on').evaluate((e) => getComputedStyle(e).backgroundColor) === 'rgb(255, 212, 0)');
  same('the days with plans of their own carry the token, and only they', c.filter((x) => x.token).map((x) => x.day), ['2026-12-21', '2026-12-22']);
  check('a card is 146 by 132 on a wide screen', JSON.stringify(await dp.locator('#dayStrip .day-card').first().evaluate((e) => [e.offsetWidth, e.offsetHeight])) === '[146,132]');
  check('Monday is on screen: 15 routes, Anders on route 1', (await rows()) === 15 && (await firstDriver()) === 'Anders');
  await dp.click('#dayStrip [data-day="2026-12-22"]');
  check('clicking Tuesday opens Tuesday\'s plan', (await rows()) === 6 && (await firstDriver()) === 'Bjørn'
    && (await dp.locator('#dateHead .date-big').innerText()) === 'Tuesday 22/12/2026');
  check('the open day is this browser\'s, and never in the plan', await dp.evaluate(() => localStorage.getItem('carcoord:pref:openDay') === '2026-12-22' && JSON.parse(localStorage.getItem('carcoord:v1')).date !== '2026-12-22'));
  check('the sheet prints Tuesday only', await dp.evaluate(() => { const t = document.getElementById('sheet').innerText; return t.includes('Bjørn') && !t.includes('Anders'); }));
  check('the sheet carries no token, icon or strip', (await dp.locator('#sheet .day-token, #sheet svg, #sheet .day-strip').count()) === 0);
  const code = await dp.evaluate(async () => { const { share } = await Share.decode(await Share.encode(state, 'day', openDay)); return { d: share.d, n: share.r.length }; });
  same('the share code carries the open day only', code, { d: '2026-12-22', n: 6 });
  await dp.click('#dayStrip [data-act="strip-step"][data-by="-1"]');
  check('‹ opens the day before', (await dp.evaluate(() => openDay)) === '2026-12-21' && (await rows()) === 15);
  await dp.click('#dayStrip [data-act="strip-step"][data-by="1"]');
  // A day with nothing planned offers Start from.
  await dp.click('#dayStrip [data-day="2026-12-23"]');
  check('a day with no plan shows the Start from bar in place of the routes', (await rows()) === 0
    && /^Nothing planned for Wednesday 23\/12 yet\. Start from:/.test(await dp.locator('#startFrom').innerText()));
  same('it offers the nearest plan before it, and Empty (no Wednesday template holds routes)',
    await dp.locator('#startFrom [data-act="start-day"]').allInnerTexts(), ["Tuesday 22/12's plan", 'Empty']);
  check('and nothing is saved, and no token appears, before one is chosen', await dp.evaluate(() => !JSON.parse(localStorage.getItem('carcoord:v1')).routes.some((r) => r.date === '2026-12-23'))
    && (await dp.locator('#dayStrip [data-day="2026-12-23"] .day-token').count()) === 0);
  await dp.click('#startFrom [data-from="day"]');
  check('starting from Tuesday\'s plan copies it, and the card gains its token', (await rows()) === 6 && (await firstDriver()) === 'Bjørn'
    && (await dp.locator('#dayStrip [data-day="2026-12-23"] .day-token').count()) === 1);
  check('as routes of its own: Tuesday keeps its ids', await dp.evaluate(() => { const t = dayRoutes('2026-12-22').map((r) => r.id), w = dayRoutes('2026-12-23').map((r) => r.id); return t.length === 6 && w.length === 6 && !w.some((id) => t.includes(id)); }));
  await dp.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').fill('Wednesday Driver');
  await dp.click('#dayStrip [data-day="2026-12-21"]');
  await dp.click('#dayStrip [data-day="2026-12-23"]');
  check('switching away and back finds Wednesday as left', (await firstDriver()) === 'Wednesday Driver');
  await dp.click('#dayStrip [data-day="2026-12-22"]');
  check('and Tuesday as it was', (await firstDriver()) === 'Bjørn');
  await dp.click('#dayStrip [data-day="2026-12-24"]');
  await dp.click('#startFrom [data-from="empty"]');
  same('Empty starts the day with the nearest plan\'s route names, and nothing filled in',
    await dp.evaluate(() => dayRoutes().map((r) => `${r.name}:${r.driver}${r.carId}${r.positionId}`)), ['1:', '2:', '3:', '4:', '5:', 'HAU 1:']);
  // Clear acts on the open day only.
  await dp.click('#dayStrip [data-day="2026-12-22"]');
  await dp.click('[data-act="clear-day"]');
  await dp.click('[data-act="clear-day"]');
  check('Clear blanks the open day only, and keeps it open', await dp.evaluate(() => openDay === '2026-12-22' && dayRoutes().every((r) => !r.driver)
    && dayRoutes('2026-12-21')[0].driver === 'Anders' && dayRoutes('2026-12-23')[0].driver === 'Wednesday Driver'));
  await dp.click('#dayStrip [data-day="2026-12-21"]');

  // Car types: four drawn buttons on the Cars tab, the icon in the rail and in the car cell.
  check('a van at Spot 1 warns about nothing', !(await dp.locator('#tab-plan .problems').count()) || !(await dp.locator('#tab-plan .problems').innerText()).includes('lift truck'));
  await dp.click('[data-act="tab"][data-tab="cars"]');
  const carRow = dp.locator('#tab-cars tbody tr', { has: dp.locator('[data-field="reg"][value="EL 41033"]') });
  same('each car has four type buttons, its own pressed', await carRow.locator('[data-act="set-type"]').evaluateAll((els) => els.map((e) => `${e.getAttribute('aria-label')}:${e.getAttribute('aria-pressed')}`)),
    ['Lift truck:false', 'Van:true', 'Pickup:false', 'Car:false']);
  check('each draws its icon, no emoji', await carRow.locator('[data-act="set-type"] svg.car-icon').count() === 4 && !/[\u{1F300}-\u{1FAFF}]/u.test(await carRow.locator('.type-chips').innerText()));
  await carRow.locator('[data-act="set-type"][data-type="lift"]').click();
  check('Lift truck is pressed and saved', await carRow.locator('[data-type="lift"]').getAttribute('aria-pressed') === 'true'
    && await dp.evaluate(() => JSON.parse(localStorage.getItem('carcoord:v1')).cars.find((x) => x.reg === 'EL 41033').type === 'lift'));
  await dp.click('[data-act="tab"][data-tab="plan"]');
  check('the rail shows its icon', await dp.locator('#tab-plan .rail-row[data-id="car-02"] .rail-type').getAttribute('title') === 'Lift truck');
  check('and so does the route\'s car cell', await dp.locator('#tab-plan tr[data-route="rt-02"] .car-cell-type').getAttribute('title') === 'Lift truck');
  // The lift-truck warning: the amber box, the row, the map.
  const liftWarn = async () => ({
    line: (await dp.locator('#tab-plan .problems li').allInnerTexts()).includes('EL 41033 is a lift truck at Spot 2, which is marked No lift trucks'),
    row: await dp.locator('#tab-plan tr[data-route="rt-02"]').evaluate((r) => r.classList.contains('warn')),
    map: (await dp.locator('#planMap .parking-spot2.parking-lift').count()) === 1,
  });
  same('a lift truck at Spot 2: an amber line, a striped row and an outlined box', await liftWarn(), { line: true, row: true, map: true });
  check('its row says so too', (await dp.locator('#tab-plan tr[data-route="rt-02"] .warntext').innerText()).includes('is a lift truck at Spot 2'));
  // The picker: grouped by type, and a lift truck says when this spot is ticked.
  await dp.locator('#tab-plan tr[data-route="rt-03"] select[data-field="carId"]').click();
  same('the car picker groups the cars by type', await dp.locator('#picker .pick-group').allInnerTexts(), ['Lift trucks', 'Vans', 'Pickups', 'Cars']);
  check('a lift truck says Spot 3 is ticked before it is picked', (await dp.locator('#picker .pick', { hasText: 'ZH 90458' }).innerText()).includes('No lift trucks at Spot 3'));
  await dp.keyboard.press('Escape');
  await dp.locator('#tab-plan tr[data-route="rt-02"] select[data-field="positionId"]').selectOption('pos-garage');
  same('moved to the Garage, all three clear', await liftWarn(), { line: false, row: false, map: false });
  await dp.click('[data-act="tab"][data-tab="positions"]');
  same('on the Positions tab, Spot 1 to 3 are ticked No lift trucks', await dp.locator('#tab-positions [data-field="noLift"]').evaluateAll((els) => els.map((e) => e.checked)),
    [true, true, true, false, false, false, false, false]);
  await dp.locator('#tab-positions tr', { has: dp.locator('[data-field="name"][value="Garage"]') }).locator('[data-field="noLift"]').check();
  await dp.click('[data-act="tab"][data-tab="plan"]');
  check('ticking the Garage brings the warning back', (await dp.locator('#tab-plan .problems li').allInnerTexts()).includes('EL 41033 is a lift truck at Garage, which is marked No lift trucks'));
  check('the dated plans log no console errors', dErrors.length === 0, dErrors.join(' | '));
  await dc.close();
}

// The move to schema 7: a schema 6 plan's routes take its date, its cars are
// vans, Spot 1 to 3 (read ignoring case and spaces) start ticked, nothing is
// written until a change, and no repair is said.
{
  const mc = await browser.newContext({ timezoneId: 'Europe/Oslo' });
  const mp = await mc.newPage();
  await mp.clock.setFixedTime(new Date('2026-12-19T09:00:00+01:00'));
  await mp.goto(base, { waitUntil: 'networkidle' });
  const v6 = JSON.stringify({
    schemaVersion: 6, date: '2026-12-21', qrOnSheet: false, labels: [], driverTags: [], drivers: [], driverGroups: [], templates: [], weekdayTemplates: true,
    cars: [{ id: 'c1', reg: 'MV11111', labelId: '', note: '' }, { id: 'c2', reg: 'MV22222', labelId: '', note: '' }],
    positions: ['Spot 1', 'spot  2', 'SPOT 3', 'Spot 4', 'Gate'].map((name, i) => ({ id: `p${i}`, name, multi: false, labelId: '', note: '' })),
    routes: [{ id: 'r1', name: '1', driver: 'Ana', carId: 'c1', positionId: 'p0', round: '', highlight: false, gapBefore: false },
      { id: 'r2', name: '2', driver: 'Bo', carId: 'c2', positionId: 'p3', round: '', highlight: false, gapBefore: false }],
  });
  await mp.evaluate((t) => { localStorage.clear(); localStorage.setItem('carcoord:pref:seenUpdate', APP_VERSION); localStorage.setItem('carcoord:pref:infoHint', 'done'); localStorage.setItem('carcoord:v1', t); }, v6);
  await mp.reload({ waitUntil: 'networkidle' });
  const m = await mp.evaluate(() => ({
    days: state.routes.map((r) => r.date), planDate: 'date' in state, types: state.cars.map((c) => c.type), ticks: state.positions.map((p) => p.noLift),
    open: openDay, token: !!document.querySelector('#dayStrip [data-day="2026-12-21"] .day-token'), notices: [...document.querySelectorAll('#notices .notice')].map((n) => n.innerText),
  }));
  same('a schema 6 plan: every route under its date, no plan date, every car a van, Spot 1 to 3 ticked',
    { days: m.days, planDate: m.planDate, types: m.types, ticks: m.ticks }, { days: ['2026-12-21', '2026-12-21'], planDate: false, types: ['van', 'van'], ticks: [true, true, true, false, false] });
  check('its day opens, with its token', m.open === '2026-12-21' && m.token);
  check('with no repair notice and no warning', m.notices.length === 0, m.notices.join(' | '));
  check('and nothing written until a change', (await mp.evaluate(() => localStorage.getItem('carcoord:v1'))) === v6);
  await mp.locator('#tab-plan tbody tr').first().locator('[data-field="driver"]').fill('Anja');
  const saved7 = JSON.parse(await mp.evaluate(() => localStorage.getItem('carcoord:v1')));
  check('one change saves schema 7, its routes dated, no plan date', saved7.schemaVersion === 7 && !('date' in saved7) && saved7.routes.every((r) => r.date === '2026-12-21'));
  // A route with a day that is not a real day: one repair line, on the open day.
  await mp.evaluate(() => { const p = JSON.parse(localStorage.getItem('carcoord:v1')); p.routes[0].date = '2026-02-30'; p.routes[1].date = 'soon'; localStorage.setItem('carcoord:v1', JSON.stringify(p)); });
  await mp.reload({ waitUntil: 'networkidle' });
  const rep = await mp.evaluate(() => ({ days: state.routes.map((r) => r.date), open: openDay, text: document.getElementById('notices').innerText }));
  check('routes on days that are not real are put on the open day, said once', rep.days.every((d) => d === rep.open) && (rep.text.match(/not on a real day/g) || []).length === 1, JSON.stringify(rep));
  await mc.close();
}

// --- every colour is a token, and the paper is never dark ---
// style.css writes colours only in custom properties, the scripts only the
// label colours they are allowed, and no dark block names a paper token.
const colourProblems = await colourGuard();
check('every colour in style.css and the scripts is a token or on the list', !colourProblems.length, colourProblems.join(' | '));

// --- the promise on the tin: nothing the page loads comes from anywhere else ---
// On a context of its own, because a refusal is logged as a console error and
// the run below fails on those — rightly, everywhere but here.
const pcCsp = await browser.newContext();
const p = await pcCsp.newPage();
await p.goto(base, { waitUntil: 'networkidle' });
const csp = await p.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '');
check('the page ships a content security policy', /default-src 'none'/.test(csp) && /script-src 'self'/.test(csp), csp);
check('and it refuses an inline script', await p.evaluate(() => {
  // An inline script is how a markup injection would have to land.
  const s = document.createElement('script');
  s.textContent = 'window.__inlineRan = 1';
  document.body.appendChild(s);
  s.remove();
  return !window.__inlineRan;
}));
check('and the app itself still ran under it', await p.evaluate(() => document.querySelectorAll('#tab-plan tbody tr').length > 0));
await pcCsp.close();

// --- prints to A4 ---
const pdf = await page.pdf({ format: 'A4', printBackground: true });
check('renders a non-empty A4 PDF', pdf.length > 1000, `${pdf.length} bytes`);

check('no console errors', errors.length === 0, errors.join(' | '));

await browser.close();
server.close();

if (skipped.length) console.log(`\n${skipped.length} group(s) skipped: this browser crashes reading back a stored file handle`);
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
