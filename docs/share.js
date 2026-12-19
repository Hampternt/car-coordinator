'use strict';
/* Sharing a finished list between PCs without a server.

   The payload refers to cars, positions and labels by their name or
   registration, never by id: ids are generated per install, so they mean
   nothing on anyone else's machine.

   Fields are only ever appended and the "CC1." tag never moves: a code has to
   stay readable on a PC running last month's build, and a code made there has
   to stay readable here.

   Wire format: "CC1." + base64url(deflate-raw(JSON)), or "CC1U." + base64url(JSON)
   where the browser has no CompressionStream. Both stay short enough for a
   URL fragment, which browsers never send to the server.

   Exposed as window.Share. */

const Share = (() => {
  const TAG = 'CC1.';
  const TAG_RAW = 'CC1U.';
  const HI = 1;      // route is highlighted pink
  const GAP = 2;     // blank line above the route

  /* ---------- base64url ---------- */
  function toB64url(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(text) {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  /* ---------- compression (optional) ---------- */
  const canCompress = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

  async function pump(bytes, stream) {
    const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await res.arrayBuffer());
  }

  /* ---------- state -> payload ---------- */
  const nameOf = (list, id) => { const x = list.find((i) => i.id === id); return x ? (x.reg || x.name) : ''; };

  // One day's plan: every route carries its date, and a code holds the routes
  // of `day` only. A plan from before dated routes has one date for all.
  function pack(state, mode, day = state.date) {
    const routes = (state.routes || []).filter((r) => !r.date || r.date === day);
    const used = (list, field) => list.filter((x) => routes.some((r) => r[field] === x.id));
    const out = {
      v: 1,
      d: day,
      r: routes.map((r) => [
        r.name,
        r.driver,
        nameOf(state.cars, r.carId),
        nameOf(state.positions, r.positionId),
        (r.highlight ? HI : 0) | (r.gapBefore ? GAP : 0),
        // Appended, never inserted, and the version tag stays 1: a build made
        // before rounds existed takes the first five and ignores this one,
        // while this build reads a five-long row as a route with no round.
        // Bumping the tag instead would make every code unreadable to the PCs
        // already using one, which is the opposite of degrading gracefully.
        r.round || '',
      ]),
      // Names of the shared positions this plan uses. Without it the receiving
      // PC recreates a Garage as single-occupancy and reports the plan it was
      // just handed as a clash.
      m: used(state.positions, 'positionId').filter((p) => p.multi).map((p) => p.name),
      // The day's cars that are not vans, as [registration, type], and the
      // spots it uses that are ticked No lift trucks. Appended, so an older
      // build reading this code ignores both.
      k: used(state.cars, 'carId').filter((c) => c.type && c.type !== 'van').map((c) => [c.reg, c.type]),
      n: used(state.positions, 'positionId').filter((p) => p.noLift === true).map((p) => p.name),
    };
    if (mode === 'all') {
      out.l = state.labels.map((l) => [l.name, l.color]);
      out.c = state.cars.map((c) => [c.reg, nameOf(state.labels, c.labelId), c.note, c.type || 'van']);
      out.p = state.positions.map((p) => [p.name, p.multi ? 1 : 0, nameOf(state.labels, p.labelId), p.note, p.noLift === true ? 1 : 0]);
      // The roster and its groups are standing lists like the fleet, so they
      // travel with "everything" and never with a day plan. A group's members
      // go by name for the same reason a route's car does.
      out.dr = (state.drivers || []).map((d) => [d.name, d.available ? 1 : 0]);
      out.dg = (state.driverGroups || []).map((g) => [g.name, g.driverIds.map((id) => nameOf(state.drivers || [], id)).filter(Boolean)]);
    }
    return out;
  }

  async function encode(state, mode, day) {
    const json = JSON.stringify(pack(state, mode, day));
    const bytes = new TextEncoder().encode(json);
    if (!canCompress()) return TAG_RAW + toB64url(bytes);
    return TAG + toB64url(await pump(bytes, new CompressionStream('deflate-raw')));
  }

  /* ---------- payload -> state ---------- */
  async function decode(text) {
    const clean = String(text || '').trim().replace(/\s+/g, '');
    const body = clean.startsWith(TAG) ? clean.slice(TAG.length)
      : clean.startsWith(TAG_RAW) ? clean.slice(TAG_RAW.length)
        : null;
    if (body === null) {
      return { error: clean ? 'That is not a Car Coordinator list. A shared list starts with "CC1.".' : 'Paste a shared list first.' };
    }
    let json;
    try {
      const bytes = fromB64url(body);
      const plain = clean.startsWith(TAG_RAW) ? bytes : await pump(bytes, new DecompressionStream('deflate-raw'));
      json = JSON.parse(new TextDecoder().decode(plain));
    } catch {
      return { error: 'That list is damaged — some of it went missing in the copy. Ask for it again.' };
    }
    if (!json || json.v !== 1 || !Array.isArray(json.r)) {
      return { error: 'That list was made by a different version of Car Coordinator.' };
    }
    // Every list in the payload is a list of rows, and everything below reads a
    // row by pulling it apart. A code that arrives truncated, or edited by hand
    // in a chat window, can parse as JSON and still hold a row that is not a
    // row — which used to throw out of the click that pasted it, leaving no
    // dialog and no word of why. Check the shape once, here, so the rest of
    // this file can go on taking a row for a row.
    const rowsOk = (v) => v === undefined || (Array.isArray(v) && v.every(Array.isArray));
    const namesOk = (v) => v === undefined || Array.isArray(v);
    if (!json.r.every(Array.isArray) || !rowsOk(json.l) || !rowsOk(json.c) || !rowsOk(json.p)
      || !rowsOk(json.dr) || !rowsOk(json.dg) || !namesOk(json.m) || !rowsOk(json.k) || !namesOk(json.n)) {
      return { error: 'That list is damaged \u2014 some of it went missing in the copy. Ask for it again.' };
    }
    return { share: json };
  }

  /* ---------- merging ----------
     Match on what a human would match on: the registration, the position
     name, the label name. Case and stray spaces should not matter. */
  const key = (s) => String(s || '').trim().toUpperCase();

  /* A share code is typed, pasted and forwarded by people, so nothing in it is
     trusted to be the type it should be. `str` is what stops an object
     reaching the page as "[object Object]"; `colour` matters more than it
     looks, because a label colour is written into an inline style and esc()
     has no reason to escape a semicolon \u2014 unchecked, a colour is a way to
     smuggle CSS onto someone else's screen. The same shapes store.js checks
     when it reads saved data, for the same reason. */
  const COLOUR = /^#[0-9a-f]{6}$/i;
  // A day the calendar has, as Store.isDay reads it: 2026-02-30 is not one.
  const isDay = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v : '');
    if (!m) return false;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
    return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
  };
  const TYPES = ['lift', 'van', 'pickup', 'car'];
  const type = (v) => (TYPES.includes(v) ? v : 'van');
  const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
  const colour = (v) => (COLOUR.test(str(v)) ? str(v) : '#c62828');

  function summarise(state, share, addMissing) {
    const haveCar = new Map(state.cars.map((c) => [key(c.reg), c]));
    const havePos = new Map(state.positions.map((p) => [key(p.name), p]));
    const unknownCars = [];
    const unknownPos = [];
    for (const [, , rawReg, rawPos] of share.r) {
      const reg = String(rawReg ?? '');
      const pos = String(rawPos ?? '');
      if (reg && !haveCar.has(key(reg)) && !unknownCars.includes(reg)) unknownCars.push(reg);
      if (pos && !havePos.has(key(pos)) && !unknownPos.includes(pos)) unknownPos.push(pos);
    }
    return {
      date: share.d,
      routes: share.r.length,
      hasEverything: Array.isArray(share.c),
      cars: share.c ? share.c.length : 0,
      positions: share.p ? share.p.length : 0,
      unknownCars,
      unknownPos,
      addMissing,
      drivers: share.dr ? share.dr.length : 0,
    };
  }

  /* Returns a brand new state; the caller decides whether to keep it. */
  function apply(state, share, opts) {
    const { mode, addMissing } = opts;          // mode: 'day' | 'all'
    const uid = () => Math.random().toString(36).slice(2, 10);
    const next = JSON.parse(JSON.stringify(state));
    const skipped = { cars: [], positions: [] };

    const labelIdByName = () => new Map(next.labels.map((l) => [key(l.name), l.id]));

    if (mode === 'all' && share.l) {
      for (const [name, color] of share.l) {
        const at = next.labels.find((l) => key(l.name) === key(name));
        if (at) at.color = colour(color);
        else next.labels.push({ id: uid(), name: str(name), color: colour(color), onSheet: false });
      }
    }

    if (mode === 'all' && share.c) {
      const labels = labelIdByName();
      for (const [reg, labelName, note, kind] of share.c) {
        const at = next.cars.find((c) => key(c.reg) === key(reg));
        const labelId = labelName ? (labels.get(key(labelName)) || '') : '';
        // A code from before car types says nothing of them: the car keeps its own.
        if (at) { at.labelId = labelId; at.note = str(note); if (kind !== undefined) at.type = type(kind); }
        else next.cars.push({ id: uid(), reg: str(reg), labelId, note: str(note), type: type(kind) });
      }
    }

    if (mode === 'all' && share.p) {
      const labels = labelIdByName();
      for (const [name, multi, labelName, note, noLift] of share.p) {
        const at = next.positions.find((p) => key(p.name) === key(name));
        const labelId = labelName ? (labels.get(key(labelName)) || '') : '';
        if (at) { at.multi = !!multi; at.labelId = labelId; at.note = str(note); if (noLift !== undefined) at.noLift = !!noLift; }
        else next.positions.push({ id: uid(), name: str(name), multi: !!multi, labelId, note: str(note), noLift: !!noLift });
      }
    }

    if (mode === 'all' && share.dr) {
      for (const [name, available] of share.dr) {
        const at = next.drivers.find((d) => key(d.name) === key(name));
        if (at) at.available = !!available;
        else next.drivers.push({ id: uid(), name: str(name), available: !!available });
      }
    }

    if (mode === 'all' && share.dg) {
      const driverIds = new Map(next.drivers.map((d) => [key(d.name), d.id]));
      for (const [name, members] of share.dg) {
        // Anyone the sender grouped but did not send is simply not in it here.
        const ids = (members || []).map((n) => driverIds.get(key(n))).filter(Boolean);
        const at = next.driverGroups.find((g) => key(g.name) === key(name));
        if (at) at.driverIds = ids;
        else next.driverGroups.push({ id: uid(), name: str(name), driverIds: ids });
      }
    }

    // Day plan last, so it can point at anything the step above just added.
    const shared = new Set((share.m || []).map(key));
    const findCar = (reg) => next.cars.find((c) => key(c.reg) === key(reg));
    const findPos = (name) => next.positions.find((p) => key(p.name) === key(name));

    const types = new Map((share.k || []).map(([reg, kind]) => [key(reg), type(kind)]));
    const noLift = new Set((share.n || []).map(key));

    // A date that is not a date would print as "//" across the top of the
    // sheet, so the day on screen is taken instead. The code's routes replace
    // that day's, and every other day's stay as they are.
    const day = isDay(share.d) ? share.d : opts.day;
    const incoming = share.r.map(([name, driver, rawReg, rawPos, flags, round]) => {
      const reg = str(rawReg);
      const pos = str(rawPos);
      let car = reg ? findCar(reg) : null;
      if (reg && !car) {
        if (addMissing) { car = { id: uid(), reg, labelId: '', note: '', type: types.get(key(reg)) || 'van' }; next.cars.push(car); }
        else if (!skipped.cars.includes(reg)) skipped.cars.push(reg);
      }
      let position = pos ? findPos(pos) : null;
      if (pos && !position) {
        if (addMissing) { position = { id: uid(), name: pos, multi: shared.has(key(pos)), labelId: '', note: '', noLift: noLift.has(key(pos)) }; next.positions.push(position); }
        else if (!skipped.positions.includes(pos)) skipped.positions.push(pos);
      }
      return {
        id: uid(), name: str(name), driver: str(driver),
        carId: car ? car.id : '', positionId: position ? position.id : '',
        round: str(round),                     // absent in codes from before rounds existed
        highlight: !!(flags & HI), gapBefore: !!(flags & GAP),
        date: day,
      };
    });
    const others = next.routes.filter((r) => r.date !== day);
    const first = next.routes.findIndex((r) => r.date === day);
    const at = first < 0 ? others.length : next.routes.slice(0, first).filter((r) => r.date !== day).length;
    next.routes = [...others.slice(0, at), ...incoming, ...others.slice(at)];

    return { state: next, skipped, day };
  }

  /* ---------- link ---------- */
  const linkFor = (payload) => `${location.origin}${location.pathname}#d=${payload}`;

  function readHash() {
    const m = /^#d=(.+)$/.exec(location.hash || '');
    if (!m) return null;
    // Drop it immediately: a share link should not survive a bookmark or a
    // reload, and it has already done its job.
    history.replaceState(null, '', location.pathname + location.search);
    return decodeURIComponent(m[1]);
  }

  return { encode, decode, apply, summarise, linkFor, readHash, canCompress };
})();
