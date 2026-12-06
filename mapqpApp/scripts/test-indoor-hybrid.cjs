// Synthetic regression tests for the P0/P1 hybrid positioning changes: shared step session across the hand-off,
// path-level matching and corner cutting, delayed and missing step counts, the uncertainty model, outdoor stride
// calibration and approach course, indoor GPS diagnostics, and heading carried through floor changes.
// Everything here is synthetic. No recorded or private data is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { fromLocal } = loadIndoor('plan-alignment');
const { positioningGraph, initialPosition, updatePosition, walkingBound, POSITIONING } = loadIndoor('indoor-positioning');
const { calibrateStride, approachCourse, approachCalibration, clearOutdoorEvidence, recordOutdoorFix, recordOutdoorSteps,
  CALIBRATION } = loadIndoor('outdoor-calibration');
const { classifyIndoorFix, readingOf, INDOOR_GPS } = loadIndoor('indoor-gps-diagnostics');

const APP = path.join(__dirname, '..');
const policy = { mode: 'avoid-stairs', allowUnverified: false };
const ORIGIN = { lat0: 42.27, lng0: -71.81 };
const node = (id, x, y, kind = 'hallway', floor = '1') => ({ id, floor, kind, access: 'public', ...fromLocal(ORIGIN, { x, y }) });
const edge = (from, to, overrides = {}) => ({ from, to, kind: 'walk', access: 'public', accessibility: 'accessible', ...overrides });
const fixture = (nodes, edges, status = 'preliminary') => ({ buildingId: 'synthetic', revision: 'hybrid-test',
  mapping: { status }, floors: [{ id: '1' }, { id: '2' }], rooms: [], nodes, edges });
const sample = (at, overrides = {}) => ({ type: 'motion', at, sensorAt: at, yaw: 0, pitch: 0, roll: 0, orientation: 0,
  acceleration: 1.1, rotationRate: 200, ...overrides });
// Piecewise-linear yaw over time, as a gyroscope-supported turn (rotation rate well above the change per sample).
const ramp = points => at => {
  for (let i = 1; i < points.length; i++) {
    if (at <= points[i][0]) { const [t0, y0] = points[i - 1], [t1, y1] = points[i]; return y0 + (y1 - y0) * (at - t0) / (t1 - t0); }
  }
  return points.at(-1)[1];
};
function tracker(pkg, floor = '1', config = POSITIONING) {
  let graph = positioningGraph(pkg, floor, policy);
  let state = initialPosition();
  const put = event => (state = updatePosition(graph, state, event, config));
  return { put, state: () => state, floor: id => { graph = positioningGraph(pkg, id, policy); },
    walk: (from, until, yaw = () => 0, overrides = {}) => { for (let at = from; at <= until; at += 50) put(sample(at, { yaw: yaw(at), ...overrides })); },
    stand: (from, until) => { for (let at = from; at <= until; at += 50) put(sample(at, { acceleration: .05 })); } };
}
const sum = parts => Object.values(parts).reduce((total, value) => total + value, 0);
const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
function invariants(state) {
  // The total is exactly the sum of its separate components, and the preliminary mapping floor is kept.
  assert.ok(near(state.uncertaintyMeters, sum(state.uncertainty)));
  if (state.anchor) assert.ok(state.uncertainty.mapping >= POSITIONING.verifiedMapAllowanceMeters);
  for (const candidate of state.candidates) assert.ok((candidate.behind ?? 0) >= 0 && (candidate.ahead ?? 0) >= 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Shared step session (real module, mocked pedometer, explicit timers).
function stepSessionHarness() {
  const js = ts.transpileModule(fs.readFileSync(path.join(APP, 'src/indoor/step-session.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const natives = [], timers = [], events = [], lifecycle = new Set();
  let clock = 0;
  const exports = {};
  new Function('exports', 'require', 'performance', 'setTimeout', 'clearTimeout', js)(exports,
    name => { if (name === 'expo-sensors') return { Pedometer: {} }; if (name === 'react-native') return {}; throw Error(name); },
    { now: () => 0 }, () => 0, () => {});
  assert.equal(exports.resetStepSessionForTests, undefined, 'no test-only reset in the app module');
  const session = exports.createStepSession({
    watch: callback => { const native = { callback, removed: false, remove() { this.removed = true; } }; natives.push(native); return native; },
    now: () => clock, setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
    onInactive: callback => { lifecycle.add(callback); return { remove: () => lifecycle.delete(callback) }; },
  });
  session.observe(event => events.push(event));
  return { joinStepSession: session.join, stepSessionInfo: session.info, natives, timers, events,
    tick: ms => { clock += ms; }, fire: () => { for (const timer of timers.splice(0)) timer.fn(); },
    background: () => { for (const callback of [...lifecycle]) callback(); } };
}

test('step session: even a brief background invalidates the handoff baseline and late callbacks', () => {
  const s = stepSessionHarness(), indoor = [];
  const outdoor = s.joinStepSession(() => {});
  s.natives[0].callback({ steps: 40 });
  outdoor.leave('handoff');
  const staleTimer = s.timers[0];
  s.background();
  s.tick(250);
  const next = s.joinStepSession(update => indoor.push(update.total));
  assert.equal(next.joined, undefined);
  assert.notEqual(next.session, outdoor.session);
  staleTimer.fn();
  s.natives[0].callback({ steps: 70 });
  s.natives[1].callback({ steps: 2 });
  assert.deepEqual(indoor, [2]);
  assert.ok(s.events.some(event => event.reason === 'app inactive'));
});

test('step session: the indoor listener joins the outdoor native session within the grace period', () => {
  const s = stepSessionHarness();
  const outdoor = [], indoor = [];
  const entry = s.joinStepSession(update => outdoor.push(update));
  assert.equal(entry.joined, undefined, 'a new session has no baseline: its first count may include earlier steps');
  assert.equal(s.natives.length, 1);
  s.tick(1000); s.natives[0].callback({ steps: 715 });
  entry.leave('hand-off');
  assert.equal(s.stepSessionInfo().closing, true);
  assert.equal(s.natives[0].removed, false, 'the native counter is not reset at the hand-off');
  s.tick(1500);
  const position = s.joinStepSession(update => indoor.push(update));
  assert.deepEqual(position.joined, { total: 715, at: 1000 });
  assert.equal(position.session, entry.session);
  assert.equal(s.natives.length, 1, 'no second native subscription');
  assert.equal(s.timers.length, 0, 'joining cancels the close timer');
  s.tick(1000); s.natives[0].callback({ steps: 720 });
  assert.deepEqual(outdoor.map(item => item.total), [715], 'a listener that left receives nothing more');
  assert.deepEqual(indoor.map(item => item.total), [720]);
  entry.leave('again');
  assert.equal(s.stepSessionInfo().listeners, 1, 'leaving twice is harmless');
});

test('step session: indoor-only starts are fresh, sessions close after the grace period, and stale callbacks are ignored', () => {
  const s = stepSessionHarness();
  const first = s.joinStepSession(() => {});
  first.leave('done');
  s.fire();
  assert.equal(s.natives[0].removed, true);
  assert.equal(s.stepSessionInfo().active, false);
  const received = [];
  const second = s.joinStepSession(update => received.push(update));
  assert.equal(second.joined, undefined, 'a session started after the grace period is fresh');
  assert.notEqual(second.session, first.session);
  s.natives[0].callback({ steps: 99 });
  assert.deepEqual(received, [], 'callbacks from the closed native subscription are ignored');
  s.natives[1].callback({ steps: 3 });
  assert.deepEqual(received.map(item => [item.session, item.total]), [[second.session, 3]]);
  // A late leave from the first session cannot close the second one.
  first.leave('late');
  assert.equal(s.stepSessionInfo().closing, false);
  second.leave('exit'); s.fire();
  assert.equal(s.natives.every(native => native.removed), true, 'no leaked native subscriptions');
});

test('step session: retention that outlived its period (timer delayed while suspended) is never joined', () => {
  const s = stepSessionHarness();
  const outdoor = s.joinStepSession(() => {});
  s.tick(500); s.natives[0].callback({ steps: 40 });
  outdoor.leave('app background');
  // The app was suspended: the close timer did not run, but ten minutes passed.
  s.tick(10 * 60 * 1000);
  const indoor = s.joinStepSession(() => {});
  assert.equal(indoor.joined, undefined, 'a stale baseline is not offered');
  assert.equal(s.natives[0].removed, true, 'the expired native subscription was closed');
  assert.equal(s.natives.length, 2, 'a fresh session started');
  assert.ok(s.events.some(event => event.phase === 'native-stopped' && event.reason === 'retention expired'));
  // A callback that arrives during an expired retention closes it, and nothing is delivered.
  indoor.leave('exit');
  s.tick(7000);
  s.natives[1].callback({ steps: 2 });
  assert.equal(s.natives[1].removed, true);
  assert.equal(s.stepSessionInfo().active, false);
});

test('step session: rapid journey changes and cancellation never leak or cross-deliver', () => {
  const s = stepSessionHarness();
  const seen = { a: [], b: [], c: [] };
  // Journey A starts and is cancelled; journey B starts within the retention period and continues the counter.
  const a = s.joinStepSession(update => seen.a.push(update.total));
  s.natives[0].callback({ steps: 10 });
  a.leave('cancelled');
  s.tick(2000);
  const b = s.joinStepSession(update => seen.b.push(update.total));
  assert.deepEqual(b.joined.total, 10);
  s.natives[0].callback({ steps: 12 });
  // B is replaced quickly by C (another screen) before any timer runs.
  b.leave('journey changed');
  const c = s.joinStepSession(update => seen.c.push(update.total));
  s.natives[0].callback({ steps: 15 });
  assert.deepEqual(seen, { a: [10], b: [12], c: [15] }, 'each update reaches only current listeners');
  c.leave('exit'); a.leave('late'); b.leave('late');
  assert.equal(s.timers.length, 1, 'one close timer');
  s.fire();
  assert.equal(s.natives.length, 1); assert.equal(s.natives[0].removed, true);
  assert.equal(s.stepSessionInfo().listeners, 0);
  const phases = s.events.map(event => event.phase);
  assert.deepEqual(phases.filter(phase => phase === 'native-started').length, 1);
  assert.deepEqual(phases.filter(phase => phase === 'native-stopped').length, 1);
});

test('estimator: a joined subscription is not a startup batch; a fresh one is', () => {
  const p = fixture([node('a', 0, 0, 'entrance'), node('b', 0, 60)], [edge('a', 'b')]);
  const run = joined => {
    const t = tracker(p);
    t.put({ type: 'subscribed', at: 0, ...(joined ? { joined: { total: 715, at: -400 } } : {}) });
    t.stand(-400, 600);
    t.put({ type: 'anchor', at: 600, anchor: { nodeId: 'a' } });
    t.walk(650, 3170);
    return t.put({ type: 'steps', at: 3170, total: (joined ? 715 : 0) + 4 });
  };
  const joined = run(true), fresh = run(false);
  assert.equal(joined.status, 'estimated');
  assert.equal(joined.steps.placed, 4);
  assert.equal(joined.joinedSession, true);
  assert.equal(fresh.status, 'withheld');
  assert.equal(fresh.lastRejection.reason, 'startup-batch');
  assert.equal(fresh.steps.placed, 0);
  for (const state of [joined, fresh]) invariants(state);
  // A joined baseline from the future or with an invalid total is ignored (treated as a fresh session).
  const t = tracker(p);
  assert.equal(t.put({ type: 'subscribed', at: 0, joined: { total: 5, at: 10 } }).counterFresh, true);
  assert.equal(t.put({ type: 'subscribed', at: 20, joined: { total: -1, at: 0 } }).counterFresh, true);
});

// ---------------------------------------------------------------------------------------------------------------
// Delayed and missing counts.
function counted(pending = true, delayedTotal = 9) {
  const p = fixture([node('a', 0, 0, 'entrance'), node('b', 0, 80)], [edge('a', 'b')], 'field-verified');
  const t = tracker(p);
  t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  t.walk(50, 2570); const first = t.put({ type: 'steps', at: 2570, total: 4 });
  t.walk(2620, 5140); const zero = pending ? t.put({ type: 'steps', at: 5140, total: 4 }) : undefined;
  t.walk(5190, 7710); const delayed = t.put({ type: 'steps', at: 7710, total: delayedTotal });
  return { first, zero, delayed };
}

test('delayed counts: walking-like motion without a count is pending uncertainty, resolved once', () => {
  const { first, zero, delayed } = counted(true, 12);
  assert.equal(first.status, 'estimated');
  assert.equal(zero.status, 'withheld');
  assert.equal(zero.reason, 'steps may not have been counted yet');
  assert.ok(zero.uncertainty.pending > 0, 'unobserved movement becomes uncertainty, not travel');
  assert.equal(zero.traveled, first.traveled, 'no step is fabricated');
  // The delayed count arrives: 8 steps. The motion bound over both intervals limits the possible movement.
  const bound = zero.uncertainty.pending + walkingBound(zero.motion.concat(delayed.motion), 5140, 7710);
  assert.equal(delayed.uncertainty.pending, 0, 'pending is cleared when counts arrive');
  assert.equal(delayed.steps.placed - first.steps.placed, 8);
  const counted8 = 8 * POSITIONING.stepMeters;
  assert.ok(near(delayed.traveled - first.traveled, counted8));
  const extra = delayed.along.unobserved;
  assert.ok(extra >= 0 && extra <= Math.max(0, bound - counted8) + 1e-6, 'the excess over the counted steps is added once');
  assert.ok(delayed.traveled - first.traveled + extra <= bound + 1e-6, 'counted travel plus unobserved never exceeds the bound');
  invariants(zero); invariants(delayed);
});

test('missed counts: repeated zero counts during walking grow uncertainty until the estimate is withheld', () => {
  const p = fixture([node('a', 0, 0, 'entrance'), node('b', 0, 80)], [edge('a', 'b')]);
  const t = tracker(p);
  t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  t.walk(50, 2570); t.put({ type: 'steps', at: 2570, total: 4 });
  let previous = t.state().uncertaintyMeters;
  for (let i = 1; i <= 3; i++) {
    t.walk(2570 + 50 + (i - 1) * 2570, 2570 + i * 2570);
    const state = t.put({ type: 'steps', at: 2570 + i * 2570, total: 4 });
    assert.ok(state.uncertaintyMeters > previous);
    assert.equal(state.estimate, undefined);
    previous = state.uncertaintyMeters;
    invariants(state);
  }
  assert.equal(t.state().reason, 'position uncertainty has grown while steps were not counted');
  // Acceleration alone never becomes travel.
  assert.equal(t.state().traveled, 4 * POSITIONING.stepMeters);
  // Standing still with zero counts adds nothing.
  const still = tracker(p);
  still.put({ type: 'subscribed', at: 0 }); still.put({ type: 'steps', at: 0, total: 0 });
  still.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  still.walk(50, 2570); const walked = still.put({ type: 'steps', at: 2570, total: 4 });
  still.stand(2620, 5140);
  assert.equal(still.put({ type: 'steps', at: 5140, total: 4 }).uncertaintyMeters, walked.uncertaintyMeters);
});

// ---------------------------------------------------------------------------------------------------------------
// Path matching.
function jog(width, jogEdge = {}) {
  return fixture([node('a', 0, 0, 'entrance'), node('j1', 0, 8), node('j2', width, 8), node('end', width, 30), node('room', -4, 6)],
    [edge('a', 'j1'), edge('j1', 'j2', jogEdge), edge('j2', 'end'), edge('j1', 'room')]);
}
function walkJog(pkg) {
  const t = tracker(pkg);
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } }); t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  // North 10 steps, then a diagonal cut toward the north-east across the jog, back to north in the next batch.
  const yaw = ramp([[0, 0], [5190, 0], [6000, 40], [8300, 40], [9000, 0]]);
  const out = [];
  [[50, 2570, 5], [2620, 5140, 10], [5190, 7710, 15], [7760, 10280, 20], [10330, 12850, 25]].forEach(([from, until, total]) => {
    t.walk(from, until, yaw); out.push(t.put({ type: 'steps', at: until, total }));
  });
  return out;
}

test('corner cutting: a short jog walked diagonally is bridged but never shown as a confident single estimate', () => {
  const [, before, cut, after, later] = walkJog(jog(3));
  assert.equal(before.status, 'estimated');
  assert.equal(cut.status, 'withheld');
  assert.equal(cut.reason, 'estimate withheld: the path may cut a short corner');
  assert.ok(cut.candidates.every(candidate => candidate.bridged > 0));
  assert.equal(cut.estimate, undefined);
  // Continuing north along the corridor beyond the jog confirms the path.
  assert.equal(after.status, 'estimated');
  assert.equal(after.estimate.heading !== undefined, true);
  assert.equal(later.status, 'estimated');
  for (const state of [cut, after, later]) invariants(state);
});

test('corner cutting never crosses long connections, restricted edges or walls', () => {
  const long = walkJog(jog(6));
  assert.equal(long[2].status, 'movement-unresolved', 'a 6 m connection is not a corner');
  const restricted = walkJog(jog(3, { access: 'restricted' }));
  assert.equal(restricted[2].status, 'movement-unresolved', 'no bridge across a restricted connection');
  // Walking straight north at the jog would pass through a wall.
  const t = tracker(jog(3));
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } }); t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.walk(50, 2570); t.put({ type: 'steps', at: 2570, total: 5 });
  t.walk(2620, 5140); t.put({ type: 'steps', at: 5140, total: 10 });
  t.walk(5190, 7710);
  assert.equal(t.put({ type: 'steps', at: 7710, total: 15 }).status, 'movement-unresolved');
});

test('a weak borderline match keeps its competitors instead of becoming a single location', () => {
  // A junction with branches at 31 degrees and -45 degrees from the walking direction. The better branch fits only
  // loosely (31 degrees), so the other branch that also fits is kept and nothing is shown.
  const toward = (bearing, meters) => ({ x: meters * Math.sin(bearing * Math.PI / 180), y: 1.3 + meters * Math.cos(bearing * Math.PI / 180) });
  const right = toward(31, 20), left = toward(-45, 20);
  const p = fixture([node('a', 0, 0, 'entrance'), node('j', 0, 1.3), node('right', right.x, right.y), node('left', left.x, left.y)],
    [edge('a', 'j'), edge('j', 'right'), edge('j', 'left')]);
  const t = tracker(p);
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } }); t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.walk(50, 2570); const state = t.put({ type: 'steps', at: 2570, total: 5 });
  assert.notEqual(state.status, 'estimated');
  assert.equal(state.estimate, undefined);
  assert.equal(state.candidates.length, 2);
  invariants(state);
});

// ---------------------------------------------------------------------------------------------------------------
// Uncertainty model: narrowing at distinctive turns and safeguards.
function junction() {
  return fixture([node('a', 0, 0, 'entrance'), node('j', 0, 7), node('east', 25, 7), node('north', 0, 30)],
    [edge('a', 'j'), edge('j', 'east'), edge('j', 'north')], 'field-verified');
}
function turnAfterUnobserved(yaw, overrides = {}) {
  const t = tracker(junction());
  t.put({ type: 'subscribed', at: 0 });
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  // Ten steps arrive in the first (startup) count: they are unobserved movement, so the range ahead is wide.
  t.walk(50, 2570); const before = t.put({ type: 'steps', at: 2570, total: 10 });
  t.walk(2620, 5140, yaw, overrides);
  return { before, after: t.put({ type: 'steps', at: 5140, total: 13 }) };
}

test('a distinctive, gyroscope-supported turn matching the junction narrows the along-path range', () => {
  const { before, after } = turnAfterUnobserved(ramp([[2620, 0], [3520, 0], [3920, 90], [5200, 90]]));
  assert.equal(before.status, 'withheld');
  assert.ok(before.uncertainty.along >= 6.5 - 1e-9);
  assert.equal(after.status, 'estimated');
  assert.equal(after.candidates[0].arcId, '1:f');
  assert.ok(after.uncertainty.along < before.uncertainty.along);
  assert.ok(after.along.released > 0 || after.along.narrowed > 0);
  assert.equal(after.uncertainty.mapping, POSITIONING.verifiedMapAllowanceMeters, 'mapping floor kept');
  invariants(after);
});

test('contradictory, mismatched or unsupported turn evidence never reduces uncertainty', () => {
  const cases = {
    mismatched: turnAfterUnobserved(ramp([[2620, 0], [3520, 0], [3820, 50], [5200, 50]])),
    contradictory: turnAfterUnobserved(ramp([[2620, 0], [3520, 0], [3920, -90], [5200, -90]])),
    unsupported: turnAfterUnobserved(ramp([[2620, 0], [3520, 0], [3570, 90], [5200, 90]]), { rotationRate: 0 }),
  };
  for (const [name, { before, after }] of Object.entries(cases)) {
    assert.ok(after.uncertaintyMeters >= before.uncertaintyMeters, `${name}: total`);
    assert.ok(after.uncertainty.along >= before.uncertainty.along, `${name}: along`);
    assert.equal(after.along.narrowed, 0, name);
    assert.equal(after.along.released, 0, name);
    assert.notEqual(after.status === 'estimated' && after.candidates[0]?.arcId === '1:f', true, `${name}: not placed east`);
    invariants(after);
  }
  assert.equal(cases.mismatched.after.status, 'withheld', 'a loose fit is withheld');
  assert.equal(cases.contradictory.after.status, 'movement-unresolved');
});

test('pending uncounted movement disables narrowing for that batch', () => {
  const t = tracker(junction());
  t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  t.walk(50, 2570); t.put({ type: 'steps', at: 2570, total: 4 });
  t.walk(2620, 5140); const zero = t.put({ type: 'steps', at: 5140, total: 4 });
  t.walk(5190, 7710, ramp([[5190, 0], [6090, 0], [6490, 90], [7800, 90]]));
  const after = t.put({ type: 'steps', at: 7710, total: 9 });
  assert.equal(after.along.narrowed, 0);
  assert.ok(after.uncertaintyMeters >= zero.uncertaintyMeters - zero.uncertainty.pending, 'pending becomes unobserved, not lost');
  invariants(after);
});

test('perfect sensing: confident junction turns keep a long walk estimated; unsupported turns do not', () => {
  // 20 m east, 15 m north, 20 m east on a field-verified map, with exact steps (5 per 2.57 s, 3.25 m) and turns
  // timed at the junctions (20 m after 15.8 s, 35 m after 27.7 s).
  const run = rotationRate => {
    const p = fixture([node('a', 0, 0, 'entrance'), node('j1', 20, 0), node('j2', 20, 15), node('end', 40, 15),
      node('spur1', 20, -10), node('spur2', 20, 30)],
    [edge('a', 'j1'), edge('j1', 'j2'), edge('j2', 'end'), edge('j1', 'spur1'), edge('j2', 'spur2')], 'field-verified');
    const t = tracker(p);
    t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
    t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
    const turns = ramp([[0, 90], [15700, 90], [16000, 0], [27600, 0], [27900, 90], [60000, 90]]);
    const states = [];
    for (let total = 5, at = 2570; total <= 80; total += 5, at += 2570) {
      t.walk(at - 2520, at, turns, { rotationRate });
      const state = t.put({ type: 'steps', at, total });
      invariants(state);
      if (state.status !== 'estimated') break;
      states.push(state);
    }
    return states;
  };
  const supported = run(200), unsupported = run(0);
  assert.ok(supported.length >= 8, `estimated for ${supported.length} batches`);
  assert.ok(supported.length > unsupported.length, 'an unsupported turn loses the estimate at the junction');
  const turned = supported.find(state => state.along.narrowings > 0);
  assert.ok(turned, 'the matching junction turn narrows the range');
  assert.ok(turned.candidates[0].ahead < turned.candidates[0].behind, 'narrowing bounds the range ahead of the junction');
  // Narrowing is modest: the range behind still grows with every step, so the 5 m automation limit is reached
  // at about the same distance with or without it. This is a property of the model, not a measured accuracy.
  assert.ok(supported.filter(state => state.uncertaintyMeters <= 5).length >= unsupported.filter(state => state.uncertaintyMeters <= 5).length);
  // Between junctions the model only grows.
  for (let i = 1; i < supported.length; i++) {
    const [a, b] = [supported[i - 1], supported[i]];
    if (b.along.narrowings === a.along.narrowings && b.along.released === a.along.released) assert.ok(b.uncertaintyMeters > a.uncertaintyMeters);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Outdoor calibration.
const BASE = Date.UTC(2026, 11, 4, 18) ;
// A straight walk on a bearing at `stride` metres per step and 2 steps per second, fixes every `fixMs`, step
// callbacks every 2.57 s. `error(t)` returns a GPS offset {x, y} in metres (correlated over time).
function outdoorWalk({ seconds = 120, bearing = 90, stride = .68, fixMs = 1000, accuracy = 3, error = () => ({ x: 0, y: 0 }),
  age = 300, start = { x: 0, y: 0 }, startAt = BASE, cadence = 2, gapEvery, stepsTotal = 0 } = {}) {
  const fixes = [], steps = [];
  const unit = { x: Math.sin(bearing * Math.PI / 180), y: Math.cos(bearing * Math.PI / 180) };
  for (let t = 0; t <= seconds * 1000; t += fixMs) {
    if (gapEvery && Math.floor(t / gapEvery) % 2 === 1) continue;
    const meters = stride * cadence * t / 1000, e = error(t);
    const point = fromLocal(ORIGIN, { x: start.x + unit.x * meters + e.x, y: start.y + unit.y * meters + e.y });
    fixes.push({ latitude: point.lat, longitude: point.lng, accuracy, timestamp: startAt + t, receivedAt: startAt + t + age });
  }
  for (let t = 0; t <= seconds * 1000; t += 2570) steps.push({ total: stepsTotal + Math.floor(cadence * t / 1000), at: startAt + t + 100, session: 1 });
  return { fixes, steps };
}
// Deterministic pseudo-random walk error (correlated, bounded by about the accuracy).
function correlated(seed, size) {
  return t => ({ x: size * Math.sin(t / 7000 + seed), y: size * Math.cos(t / 11000 + seed * 2) });
}

test('calibration: long, straight, accurate walking gives a stride with an honest error', () => {
  const { fixes, steps } = outdoorWalk({ error: correlated(1, 2) });
  const result = calibrateStride(fixes, steps);
  assert.equal(result.status, 'calibrated');
  assert.ok(Math.abs(result.strideMeters - .68) < .03, String(result.strideMeters));
  assert.ok(result.errorMeters > 0 && result.errorMeters < .07);
  assert.ok(Math.abs(result.strideMeters - .68) <= 3 * result.errorMeters, 'the stated error covers the true stride');
});

test('calibration: correlated GPS errors are not averaged away by more frequent readings', () => {
  const slow = calibrateStride(...Object.values(outdoorWalk({ fixMs: 1000, error: correlated(3, 2) })));
  const fast = calibrateStride(...Object.values(outdoorWalk({ fixMs: 250, error: correlated(3, 2) })));
  assert.equal(slow.status, 'calibrated'); assert.equal(fast.status, 'calibrated');
  assert.ok(fast.errorMeters >= slow.errorMeters * .9, 'four times the readings do not shrink the error');
});

test('calibration rejects stale, inaccurate, interrupted, frozen and contradictory evidence and keeps the default', () => {
  const stale = calibrateStride(...Object.values(outdoorWalk({ age: 3000 })));
  assert.equal(stale.status, 'insufficient'); assert.ok(stale.rejected.stale > 0);
  const inaccurate = calibrateStride(...Object.values(outdoorWalk({ accuracy: 12 })));
  assert.equal(inaccurate.status, 'insufficient'); assert.ok(inaccurate.rejected.accuracy > 0);
  const interrupted = calibrateStride(...Object.values(outdoorWalk({ gapEvery: 20000 })));
  assert.equal(interrupted.status, 'insufficient');
  // A frozen fix repeated many times counts once and gives no movement.
  const frozen = outdoorWalk({ stride: 0 });
  const frozenResult = calibrateStride(frozen.fixes, outdoorWalk().steps);
  assert.equal(frozenResult.status, 'insufficient'); assert.ok(frozenResult.rejected.repeated > 0);
  // GPS movement without counted steps, or steps without GPS movement, is contradictory.
  const noSteps = outdoorWalk({ cadence: 0 });
  assert.equal(calibrateStride(outdoorWalk().fixes, noSteps.steps).status, 'insufficient');
  const noMovement = outdoorWalk({ stride: .001 });
  assert.equal(calibrateStride(noMovement.fixes, noMovement.steps).status, 'insufficient');
  // The calibration used by Indoor Guidance falls back to the default when there is no evidence.
  clearOutdoorEvidence();
  const fallback = approachCalibration({ lat: 42.27, lng: -71.81 }, BASE, POSITIONING.stepMeters);
  assert.equal(fallback.stride.status, 'insufficient');
});

test('calibration: a biased segment (readings sliding along a facade) disagrees and keeps the default', () => {
  const good = outdoorWalk({ seconds: 120, error: correlated(5, 1.5) });
  // Each segment alone passes the precision limit.
  assert.equal(calibrateStride(good.fixes, good.steps).status, 'calibrated');
  // The second straight segment has a growing bias along the walking direction: 30 m over 120 s.
  const biased = outdoorWalk({ seconds: 120, start: { x: 200, y: 0 }, startAt: BASE + 130000, stepsTotal: 260,
    error: t => ({ x: 30 * t / 120000, y: 0 }) });
  const result = calibrateStride([...good.fixes, ...biased.fixes], [...good.steps, ...biased.steps]);
  assert.equal(result.status, 'insufficient');
  assert.equal(result.reason, 'segments disagree');
});

test('approach course: a straight approach toward the entrance is a weak prior; sliding along the facade is not', () => {
  const entrance = fromLocal(ORIGIN, { x: 0, y: 0 });
  // Walking west toward the entrance for 15 s, ending 3 m from it.
  const toward = outdoorWalk({ seconds: 15, bearing: 270, start: { x: 23.4, y: 0 } });
  const handoff = BASE + 15500;
  const course = approachCourse(toward.fixes, toward.steps, entrance, handoff, .68);
  assert.equal(course.status, 'available');
  assert.ok(Math.abs(course.bearing - 270) < 5);
  assert.ok(course.errorDegrees >= CALIBRATION.courseErrorFloor, 'the prior is never sharper than its floor');
  // Readings sliding north along the facade past the entrance.
  const sliding = outdoorWalk({ seconds: 15, bearing: 0, start: { x: 3, y: -12 } });
  assert.equal(approachCourse(sliding.fixes, sliding.steps, entrance, handoff, .68).status, 'unavailable');
  // Readings that move three times faster than the counted steps allow.
  const fast = outdoorWalk({ seconds: 15, bearing: 270, start: { x: 60, y: 0 }, stride: 2 });
  fast.steps = outdoorWalk({ seconds: 15 }).steps;
  const inconsistent = approachCourse(fast.fixes, fast.steps, entrance, handoff, .68);
  assert.equal(inconsistent.status, 'unavailable');
});

test('approach prior only orders candidates and never selects a direction', () => {
  const p = fixture([node('a', 0, 0, 'entrance'), node('west', -20, 0), node('north', 0, 20)], [edge('a', 'west'), edge('a', 'north')]);
  const without = tracker(p).put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  const withPrior = tracker(p).put({ type: 'anchor', at: 0, anchor: { nodeId: 'a',
    prior: { bearing: 270, errorDegrees: 30, source: 'outdoor-course' } } });
  for (const state of [without, withPrior]) {
    assert.equal(state.status, 'ambiguous');
    assert.equal(state.candidates.length, 2);
    assert.equal(state.estimate, undefined, 'a direction still has to be chosen or shown by movement');
  }
  assert.equal(withPrior.candidates[0].arcId, '0:f', 'the westward direction is ordered first');
  assert.ok(withPrior.candidates[1].score <= POSITIONING.priorWeight);
});

// ---------------------------------------------------------------------------------------------------------------
// Indoor GPS diagnostics.
test('indoor GPS readings are classified for research: cached, stale, repeated, out of order and inaccurate', () => {
  const start = 1_000_000;
  const reading = (overrides = {}) => ({ latitude: 42.27, longitude: -71.81, accuracy: 12, altitude: 150, altitudeAccuracy: 4,
    speed: .8, course: 270, timestamp: start + 1000, receivedAt: start + 1200, ...overrides });
  assert.deepEqual(classifyIndoorFix(reading(), undefined, start).flags, []);
  assert.ok(classifyIndoorFix(reading({ timestamp: start - 5000, receivedAt: start + 10 }), undefined, start).flags.includes('cached'));
  assert.ok(classifyIndoorFix(reading({ receivedAt: start + 1000 + INDOOR_GPS.maxAgeMs + 1 }), undefined, start).flags.includes('stale'));
  assert.ok(classifyIndoorFix(reading(), reading(), start).flags.includes('repeated'));
  assert.ok(classifyIndoorFix(reading({ timestamp: start + 500 }), reading(), start).flags.includes('out-of-order'));
  assert.ok(classifyIndoorFix(reading({ accuracy: 80 }), undefined, start).flags.includes('inaccurate'));
  assert.ok(classifyIndoorFix(reading({ accuracy: null }), undefined, start).flags.includes('no-accuracy'));
  assert.equal(classifyIndoorFix(reading({ latitude: NaN }), undefined, start).usable, false);
  // iOS reports -1 for unknown speed and course; those become null rather than numbers.
  const converted = readingOf({ coords: { latitude: 1, longitude: 2, accuracy: 5, altitude: null, speed: -1, heading: -1 }, timestamp: 5 }, 9);
  assert.equal(converted.speed, null); assert.equal(converted.course, null); assert.equal(converted.receivedAt, 9);
});

test('diagnostic GPS remains isolated while positioning receives the existing raw location feed', () => {
  const read = file => fs.readFileSync(path.join(APP, file), 'utf8');
  for (const file of ['src/indoor/indoor-floor-detection.ts', 'src/indoor/indoor-progress.ts',
    'src/indoor/indoor-deviation.ts', 'src/indoor/indoor-automation.ts', 'src/indoor/automation-evidence.ts',
    'src/hooks/use-indoor-floor-detection.ts']) {
    const source = read(file);
    assert.doesNotMatch(source, /indoor-gps|raw-location|expo-location|outdoor-calibration/, file);
  }
  const hook = read('src/hooks/use-indoor-gps-diagnostics.ts');
  assert.doesNotMatch(hook, /indoor-positioning|floor-detection|indoor-progress|indoor-automation|indoor-deviation/);
  assert.doesNotMatch(hook, /requestForegroundPermissionsAsync|requestBackgroundPermissionsAsync/, 'no new permission prompt');
  assert.match(hook, /!enabled \|\| !focused/, 'diagnostics run only when enabled and focused');
  assert.doesNotMatch(hook, /__DEV__/, 'diagnostics behave the same in all builds');
  const positioning = read('src/hooks/use-indoor-positioning.ts');
  assert.match(positioning, /subscribeRawFixes/, 'uses the existing location subscription');
  assert.doesNotMatch(positioning, /requestForegroundPermissionsAsync|requestBackgroundPermissionsAsync/, 'no new location permission prompt');
  // Indoor Guidance passes the readings to nothing but the diagnostic text.
  const screen = read('src/components/indoor-navigation-panel.tsx');
  const uses = screen.match(/gpsDiagnostics\.[a-zA-Z.]+/g) ?? [];
  assert.ok(uses.length > 0);
  for (const use of uses) assert.match(use, /^gpsDiagnostics\.(status|counts\.(received|usable))$/);
  const positioningCall = screen.slice(screen.indexOf('useIndoorPositioning({'), screen.indexOf('});', screen.indexOf('useIndoorPositioning({')));
  assert.doesNotMatch(positioningCall, /gps/i);
});

test('outdoor calibration evidence is buffered in memory, bounded by age and count', () => {
  clearOutdoorEvidence();
  const { fixes, steps } = outdoorWalk({ seconds: 30 });
  for (const fix of fixes) recordOutdoorFix(fix);
  for (const entry of steps) recordOutdoorSteps(entry);
  const late = { ...fixes[0], timestamp: BASE + CALIBRATION.bufferMs + 60000, receivedAt: BASE + CALIBRATION.bufferMs + 60300 };
  recordOutdoorFix(late);
  const { outdoorEvidence } = loadIndoor('outdoor-calibration');
  assert.deepEqual(outdoorEvidence().fixes, [late], 'readings older than the buffer are dropped');
  clearOutdoorEvidence();
  assert.equal(outdoorEvidence().fixes.length + outdoorEvidence().steps.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// Heading carried through a floor change.
function ride(motion) {
  const p = fixture([node('a', 0, 0, 'entrance'), node('lift', 0, 10, 'elevator'),
    node('lift2', 0, 10, 'elevator', '2'), node('w', -20, 10, 'hallway', '2'), node('e', 20, 10, 'hallway', '2')],
  [edge('a', 'lift'), edge('lift2', 'w'), edge('lift2', 'e')]);
  const t = tracker(p);
  t.put({ type: 'subscribed', at: 0 }); t.put({ type: 'steps', at: 0, total: 0 });
  t.put({ type: 'anchor', at: 0, anchor: { nodeId: 'a' } });
  t.walk(50, 2570, () => 0, { verticalRate: 0 }); t.put({ type: 'steps', at: 2570, total: 4 });
  t.put({ type: 'suspend', at: 2600 });
  motion(t);
  t.floor('2');
  return t.put({ type: 'anchor', at: 40000, anchor: { nodeId: 'lift2' } });
}
// Turning 90 degrees to the right inside the elevator, with consistent gyroscope rotation about gravity.
const turnInLift = (overrides = {}) => t => {
  for (let at = 2650, yaw = 0; at <= 39950; at += 50) {
    const next = at < 10000 ? 0 : Math.min(90, (at - 10000) / 10);
    t.put(sample(at, { yaw: next, acceleration: .05, verticalRate: (next - yaw) * 20, ...overrides(at) }));
    yaw = next;
  }
};

test('carried heading: continuous, consistent rotation through a floor change is a weak prior only', () => {
  const state = ride(turnInLift(() => ({})));
  assert.equal(state.lastCarry.used, true);
  assert.ok(state.lastCarry.disagreement <= POSITIONING.carryAgreement);
  assert.ok(Math.abs(state.lastCarry.yaw - 90) < 1);
  // Facing east after the ride: east is ordered first, but both directions stay and a choice is still required.
  assert.equal(state.status, 'ambiguous');
  assert.equal(state.candidates.length, 2);
  assert.equal(state.estimate, undefined);
  assert.equal(state.candidates[0].arcId, '2:f', 'east (edge 2) is ordered first');
});

test('carried heading is broken by gaps, handling, unsupported attitude jumps or missing gyroscope data', () => {
  const gap = ride(t => { t.put(sample(2650, { verticalRate: 0, acceleration: .05 })); t.put(sample(9000, { verticalRate: 0, acceleration: .05 })); });
  assert.equal(gap.lastCarry.used, false); assert.match(gap.lastCarry.broken, /interrupted/);
  const handled = ride(turnInLift(at => at === 20000 ? { pitch: 60 } : {}));
  assert.equal(handled.lastCarry.used, false); assert.match(handled.lastCarry.broken, /repositioned/);
  const jump = ride(t => {
    t.put(sample(2650, { verticalRate: 0, acceleration: .05, rotationRate: 0 }));
    t.put(sample(2700, { yaw: 40, verticalRate: 0, acceleration: .05, rotationRate: 0 }));
  });
  assert.equal(jump.lastCarry.used, false); assert.match(jump.lastCarry.broken, /unsupported attitude/);
  const noGyro = ride(turnInLift(() => ({ verticalRate: undefined })));
  assert.equal(noGyro.lastCarry.used, false); assert.match(noGyro.lastCarry.broken, /gyroscope/);
  // Attitude yaw and gyroscope disagree (the attitude turned, the gyroscope did not).
  const disagree = ride(turnInLift(() => ({ verticalRate: 0 })));
  assert.equal(disagree.lastCarry.used, false); assert.match(disagree.lastCarry.broken, /disagree/);
  for (const state of [gap, handled, jump, noGyro, disagree]) {
    assert.equal(state.status, 'ambiguous');
    assert.ok(state.candidates.every(candidate => candidate.score === 0), 'no prior without a valid carry');
  }
});

test('gradually changing how the phone is carried invalidates heading through a floor change', () => {
  const state = ride(t => {
    for (let at = 2650; at <= 39950; at += 50) {
      // A gradual tilt of 2.5 degrees per sample was previously missed by the adjacent-sample check.
      const pitch = Math.min(40, Math.max(0, (at - 10000) / 20));
      t.put(sample(at, { pitch, acceleration: .05, verticalRate: 0 }));
    }
  });
  assert.equal(state.lastCarry.used, false);
  assert.match(state.lastCarry.broken, /repositioned/);
  assert.equal(state.status, 'ambiguous');
  assert.ok(state.candidates.every(candidate => candidate.score === 0));
});
