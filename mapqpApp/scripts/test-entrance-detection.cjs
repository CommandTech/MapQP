// Phase 8: entrance detection evidence. Synthetic GPS traces (local metres around a doorway) drive the pure detector.
// Thresholds are provisional; these tests pin the safety rules, not field accuracy.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const detection = loadIndoor('entrance-detection');
const { updateDetector, initialDetector, doorwayGates, traceEntry, appendTrace, emptyTrace, DETECTION_THRESHOLDS: T } = detection;

const RAD = Math.PI / 180;
const EARTH = 6_371_008.8;
const ORIGIN = { lat: 42.0, lng: -71.0 };
const toLatLng = (x, y) => ({ lat: ORIGIN.lat + y / (RAD * EARTH), lng: ORIGIN.lng + x / (RAD * EARTH * Math.cos(ORIGIN.lat * RAD)) });
// Gate A at the origin, facing east (inside is +x). Gate B 60 m north. Gate C 10 m north (ambiguous with A).
const gate = (id, x, y, inward = { x: 1, y: 0 }) => ({ entranceId: id, name: `${id} Door`, ...toLatLng(x, y), inward });
const A = gate('a', 0, 0);
const B = gate('b', 0, 60);
const C = gate('c', 0, 10);
const T0 = 1_000_000;

function run(gates, events, { start = T0 } = {}) {
  let state = updateDetector(initialDetector(), { type: 'reset', key: 'j:a', gates, now: start });
  const proposals = [];
  for (const event of events) {
    state = updateDetector(state, event);
    if (state.proposal && proposals.at(-1)?.id !== state.proposal.id) proposals.push(state.proposal);
  }
  return { state, proposals };
}
const fix = (x, y, t, accuracy = 5, receivedAt = t + 200) => ({ type: 'fix', fix: { latitude: toLatLng(x, y).lat,
  longitude: toLatLng(x, y).lng, accuracy, timestamp: t, receivedAt } });
// A straight walk from (x0, y0) to (x1, y1) at `speed` m/s, one reading every `every` ms.
function walk(x0, y0, x1, y1, { t = T0, speed = 1.2, every = 1000, accuracy = 5, noise = () => [0, 0] } = {}) {
  const length = Math.hypot(x1 - x0, y1 - y0);
  const count = Math.max(1, Math.round(length / (speed * every / 1000)));
  return Array.from({ length: count + 1 }, (_, i) => {
    const [nx, ny] = noise(i);
    return fix(x0 + (x1 - x0) * i / count + nx, y0 + (y1 - y0) * i / count + ny, t + i * every,
      typeof accuracy === 'function' ? accuracy(i) : accuracy);
  });
}
const steps = (total, at) => ({ type: 'steps', total, at });
const lastT = (events) => events.filter((e) => e.type === 'fix').at(-1).fix.timestamp;
// Deterministic pseudo-noise.
const jitter = (amplitude, seed = 1) => (i) => [amplitude * Math.sin(i * 1.7 + seed), amplitude * Math.cos(i * 2.3 + seed)];

test('walking in through the doorway with steps is crossing evidence strong enough for the experimental countdown', () => {
  const path = walk(-30, 0, 10, 0);
  const events = [steps(100, T0 - 1), ...path.slice(0, 26), steps(130, T0 + 26_000), ...path.slice(26)];
  const { proposals, state } = run([A], events);
  assert.equal(proposals.length, 1, 'one proposal, not one per reading');
  assert.equal(proposals[0].entranceId, 'a');
  assert.equal(proposals[0].strength, 'auto');
  assert.equal(proposals[0].basis, 'crossing');
  assert.match(state.note, /steps since near/);
});

test('walking in without step evidence (no pedometer, or a wheelchair with no steps) only suggests confirmation', () => {
  const noPedometer = run([A], [{ type: 'steps-unavailable' }, ...walk(-30, 0, 10, 0)]);
  assert.equal(noPedometer.proposals.length, 1);
  assert.equal(noPedometer.proposals[0].strength, 'suggest');
  assert.match(noPedometer.state.note, /no step evidence/);
  // Wheelchair: the pedometer works but counts nothing. Movement is still recognised, never as automatic entry.
  const wheelchair = run([A], [steps(40, T0 - 1), ...walk(-30, 0, 10, 0, { speed: 1.0 }), steps(40, T0 + 60_000)]);
  assert.equal(wheelchair.proposals.length, 1);
  assert.equal(wheelchair.proposals[0].strength, 'suggest');
});

test('walking past the doorway at 3, 6 and 10 m never proposes entry', () => {
  for (const offset of [3, 6, 10]) {
    const { proposals, state } = run([A], [steps(0, T0 - 1), ...walk(-offset, -40, -offset, 40), steps(80, T0 + 70_000)]);
    assert.equal(proposals.length, 0, `${offset} m`);
    assert.equal(state.proposal, undefined);
  }
});

test('GPS drift while walking parallel to the building, including single readings inside, never proposes entry', () => {
  // Walking 4 m outside with ±3 m drift, and two isolated readings that jump inside with large or matching uncertainty.
  const events = walk(-4, -40, -4, 40, { noise: jitter(3) });
  events.splice(30, 0, fix(6, 1, T0 + 29_500, 6));          // one reading 6 m inside (±6 m): not two in a row
  events.splice(36, 0, fix(12, 0, T0 + 35_500, 12));        // far inside but ±12 m: not crossing quality
  const { proposals } = run([A], [steps(0, T0 - 1), ...events, steps(90, T0 + 80_000)]);
  assert.equal(proposals.length, 0);
});

test('GPS degradation while walking past an entrance is not entry evidence', () => {
  const past = walk(-3, -30, -3, 30, { accuracy: (i) => (i > 25 ? 40 : 5) });
  assert.equal(run([A], [steps(0, T0 - 1), ...past, steps(60, T0 + 60_000)]).proposals.length, 0);
  // Losing the signal entirely beside the doorway while walking past (no inward movement).
  const lost = walk(-3, -20, -3, 2);
  const after = run([A], [steps(0, T0 - 1), ...lost, steps(40, lastT(lost) + 1000), { type: 'tick', now: lastT(lost) + 10_000 }]);
  assert.equal(after.proposals.length, 0);
});

test('standing outside near the doorway, or approaching and then leaving, never proposes entry', () => {
  const standing = Array.from({ length: 60 }, (_, i) => fix(-5 + Math.sin(i) * 1.5, Math.cos(i * 1.3) * 1.5, T0 + i * 1000, 6));
  assert.equal(run([A], standing).proposals.length, 0);
  const approachLeave = [...walk(-40, 0, -3, 0), ...walk(-3, 0, -40, 0, { t: T0 + 40_000 })];
  const { proposals, state } = run([A], approachLeave);
  assert.equal(proposals.length, 0);
  assert.notEqual(state.tracks.a.status, 'near', 'leaving resets the doorway state');
});

test('a single reading inside the building under its reported uncertainty is not sufficient', () => {
  const events = [...walk(-30, 0, -4, 0), fix(4, 0, T0 + 23_000, 4)];
  assert.equal(run([A], events).proposals.length, 0, 'one reading');
  // Two readings 4 m inside, but each ±8 m: the uncertainty reaches back outside the doorway.
  const uncertain = [...walk(-30, 0, -4, 0), fix(4, 0, T0 + 23_000, 8), fix(5, 0, T0 + 24_000, 8)];
  assert.equal(run([A], uncertain).proposals.length, 0, 'inside by less than the uncertainty');
});

test('signal loss after walking into the doorway suggests confirmation; degradation alone never does', () => {
  const approach = walk(-20, 0, -2, 0, { every: 1500 });
  const t = lastT(approach);
  const degraded = run([A], [steps(0, T0 - 1), ...approach, steps(20, t + 500), fix(3, 0, t + 1500, 45)]);
  assert.equal(degraded.proposals.length, 1);
  assert.equal(degraded.proposals[0].basis, 'signal-loss');
  assert.equal(degraded.proposals[0].strength, 'suggest', 'signal loss never authorises automatic entry');
  const gap = run([A], [...approach, { type: 'tick', now: t + T.fixGapMs + 100 }]);
  assert.equal(gap.proposals.length, 1, 'no readings at all after the approach (GPS movement evidence)');
  assert.equal(gap.proposals[0].strength, 'suggest');
  // Standing at the doorway, then degraded readings: no movement into the building, no proposal.
  const still = Array.from({ length: 12 }, (_, i) => fix(-3, 0, T0 + i * 1000, 5));
  assert.equal(run([A], [...still, fix(-3, 0, T0 + 13_000, 60), { type: 'tick', now: T0 + 30_000 }]).proposals.length, 0);
  // Degradation far from any doorway.
  const far = Array.from({ length: 12 }, (_, i) => fix(-30 - i, 0, T0 + i * 1000, i > 8 ? 50 : 5));
  assert.equal(run([A], far).proposals.length, 0);
});

test('entry through a different entrance is attributed to that entrance; nearby entrances are ambiguous', () => {
  const other = run([A, B], walk(-30, 60, 10, 60));
  assert.equal(other.proposals.length, 1);
  assert.equal(other.proposals[0].entranceId, 'b');
  const ambiguous = run([A, C], walk(-30, 0, 10, 0));
  assert.equal(ambiguous.proposals.length, 0, 'entrances 10 m apart: manual confirmation only');
  assert.equal(ambiguous.state.note, 'ambiguous entrance: confirm manually');
});

test('invalid, duplicate, out-of-order and stale readings are ignored', () => {
  const { state } = run([A], walk(-30, 0, -15, 0));
  const t = state.lastFix.timestamp;
  // Rejected readings are counted with their reason, and leave the evidence untouched.
  const same = (event, reason) => {
    const next = updateDetector(state, event);
    assert.equal(next.tracks, state.tracks, reason);
    assert.equal(next.lastFix, state.lastFix, reason);
    assert.equal(next.proposal, state.proposal, reason);
    assert.equal(next.readings.received, state.readings.received + 1);
    assert.equal(next.readings.accepted, state.readings.accepted);
    assert.equal(next.readings.rejected, state.readings.rejected + 1);
    assert.equal(next.readings.last.accepted, false);
    assert.equal(next.readings.lastRejection.reason, reason);
    assert.equal(next.readings.last.latitude, undefined, 'no coordinates are kept for a rejected reading');
  };
  same(fix(-14, 0, t), 'duplicate-or-out-of-order');
  same(fix(-14, 0, t - 500), 'duplicate-or-out-of-order');
  same(fix(-14, 0, t + 1000, 5, t + 1000 + T.staleFixMs + 1), 'stale');
  same({ type: 'fix', fix: { latitude: NaN, longitude: 0, accuracy: 5, timestamp: t + 1000, receivedAt: t + 1000 } }, 'invalid');
  same({ type: 'fix', fix: { latitude: 91, longitude: 0, accuracy: 5, timestamp: t + 1000, receivedAt: t + 1000 } }, 'invalid');
  const hidden = updateDetector(state, { type: 'foreground', active: false, now: t + 100 });
  assert.equal(updateDetector(hidden, fix(-14, 0, t + 1000)).readings.lastRejection.reason, 'background');
  const back = updateDetector(hidden, { type: 'foreground', active: true, now: t + 60_000 });
  assert.equal(updateDetector(back, fix(-14, 0, t + 1000, 5, t + 60_100)).readings.lastRejection.reason, 'before-return');
  assert.equal(state.readings.received, state.readings.accepted, 'every reading of the walk was accepted');
  // Unknown accuracy is never treated as good.
  const unknown = updateDetector(state, { type: 'fix', fix: { ...fix(-14, 0, t + 1000).fix, accuracy: null } });
  assert.equal(unknown.tracks.a.latest.accuracy, Infinity);
  assert.equal(unknown.tracks.a.good.length, state.tracks.a.good.length);
});

test('contradictory readings withdraw a proposal: moving away, or clearly outside the doorway', () => {
  const entered = run([A], walk(-30, 0, 10, 0));
  const t = entered.state.lastFix.timestamp;
  assert.ok(entered.state.proposal);
  const outside = updateDetector(entered.state, fix(-7, 0, t + 1000, 4));
  assert.equal(outside.proposal, undefined);
  assert.equal(outside.note, 'contradicted: outside the doorway');
  const away = updateDetector(entered.state, fix(-25, 0, t + 1000, 8));
  assert.equal(away.proposal, undefined);
  assert.equal(away.note, 'contradicted: moved away');
  // A poor reading outside is not a contradiction.
  assert.ok(updateDetector(entered.state, fix(-7, 0, t + 1000, 30)).proposal);
});

test('backgrounding withdraws evidence; returning needs fresh foreground evidence, not stale readings or saved steps', () => {
  const half = walk(-30, 0, -5, 0);
  let { state } = run([A], [steps(10, T0 - 1), ...half]);
  const t = lastT(half);
  state = updateDetector(state, { type: 'foreground', active: false, now: t + 500 });
  assert.equal(state.tracks.a.status, 'far');
  const ignored = updateDetector(state, fix(5, 0, t + 1000));
  assert.equal(ignored.tracks, state.tracks, 'no readings are used in the background');
  assert.equal(ignored.lastFix, undefined);
  const back = t + 120_000;
  state = updateDetector(state, { type: 'foreground', active: true, now: back });
  // A reading recorded while away arrives late; the pedometer reports the steps walked meanwhile.
  const late = updateDetector(state, fix(6, 0, t + 30_000, 5, back + 100));
  assert.equal(late.tracks, state.tracks);
  assert.equal(late.readings.lastRejection.reason, 'before-return');
  state = updateDetector(state, steps(400, back + 200));
  state = updateDetector(state, fix(6, 0, back + 1000));
  state = updateDetector(state, fix(7, 0, back + 2000));
  assert.equal(state.proposal, undefined, 'readings already inside with background steps do not authorise entry');
  // A proposal present when the app goes to the background is withdrawn.
  const entered = run([A], walk(-30, 0, 10, 0)).state;
  const hidden = updateDetector(entered, { type: 'foreground', active: false, now: entered.lastFix.timestamp + 100 });
  assert.equal(hidden.proposal, undefined);
  assert.equal(hidden.note, 'backgrounded');
});

test('"Not yet" suppresses that entrance until the user moves away or time passes', () => {
  const entered = run([A], walk(-30, 0, 8, 0));
  const t = entered.state.lastFix.timestamp;
  let state = updateDetector(entered.state, { type: 'suppress', entranceId: 'a', reason: 'not yet', now: t });
  assert.equal(state.proposal, undefined);
  for (let i = 1; i <= 5; i++) state = updateDetector(state, fix(8 + i, 0, t + i * 1000));
  assert.equal(state.proposal, undefined, 'still inside: no repeated prompt');
  // Leaving 25 m or more clears the suppression; a later real entry is proposed again.
  const out = walk(10, 0, -30, 0, { t: t + 6000 });
  for (const event of out) state = updateDetector(state, event);
  assert.equal(state.suppressed.a, undefined);
  for (const event of walk(-30, 0, 10, 0, { t: lastT(out) + 1000 })) state = updateDetector(state, event);
  assert.ok(state.proposal);
  // Otherwise suppression expires after the provisional time.
  const timed = updateDetector(updateDetector(entered.state, { type: 'suppress', entranceId: 'a', reason: 'not yet', now: t }),
    { type: 'tick', now: t + T.notYetMs + 1 });
  assert.equal(timed.suppressed.a, undefined);
});

test('trace recording keeps readings, accuracy, movement, detector states and reasons, and only when started', () => {
  const events = [steps(5, T0 - 1), ...walk(-30, 0, 10, 0)];
  let state = initialDetector('j:a', [A], T0);
  let trace = emptyTrace;
  for (const event of events) { state = updateDetector(state, event); trace = appendTrace(trace, traceEntry(state, event)); }
  assert.equal(trace.entries.length, 0, 'nothing is kept unless recording was started');
  trace = { recording: true, startedAt: T0, entries: [] };
  state = initialDetector('j:a', [A], T0);
  for (const event of events) { state = updateDetector(state, event); trace = appendTrace(trace, traceEntry(state, event)); }
  trace = appendTrace(trace, traceEntry(state, { type: 'action', now: T0 + 50_000 }, 'not yet'));
  assert.equal(trace.entries.length, events.length + 1);
  const withFix = trace.entries.find((entry) => entry.fix);
  assert.equal(withFix.fix.accuracy, 5);
  assert.ok(Number.isFinite(withFix.fix.timestamp) && Number.isFinite(withFix.fix.receivedAt));
  assert.equal(trace.entries[0].steps, 5);
  assert.ok(trace.entries.some((entry) => entry.gates.a.status === 'near'));
  assert.ok(trace.entries.some((entry) => entry.proposal?.reasons.length));
  assert.equal(trace.entries.at(-1).action, 'not yet');
  assert.deepEqual({ ...withFix.reading }, { accepted: true, reason: undefined, received: 1, acceptedCount: 1, rejected: 0 });
  // A rejected reading is recorded with its reason.
  const stale = fix(0, 0, T0 + 60_000, 5, T0 + 60_000 + T.staleFixMs + 1);
  const after = updateDetector(state, stale);
  assert.equal(traceEntry(after, stale).reading.reason, 'stale');
  assert.equal(traceEntry(after, stale).reading.accepted, false);
  JSON.stringify(trace);
});

test('private Unity Hall: every entrance has a doorway gate facing into the building', {
  skip: !fs.existsSync(path.join(__dirname, '../private/packages/unity-hall.json')),
}, () => {
  const unity = require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(path.join(__dirname, '../private/packages/unity-hall.json'), 'utf8')));
  const gates = doorwayGates(unity);
  assert.equal(gates.length, unity.entrances.length);
  for (const entry of gates) assert.ok(entry.inward, entry.name);
  // Entrances closer than the ambiguity radius would always need manual confirmation.
  const close = [];
  for (const a of gates) for (const b of gates) {
    if (a.entranceId < b.entranceId) {
      const d = Math.hypot((a.lat - b.lat) * RAD * EARTH, (a.lng - b.lng) * RAD * EARTH * Math.cos(a.lat * RAD));
      if (d < T.ambiguityRadius) close.push(`${a.name}/${b.name}`);
    }
  }
  assert.deepEqual(close, []);
});
