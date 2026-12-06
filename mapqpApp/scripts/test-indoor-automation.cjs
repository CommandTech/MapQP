const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { compile, loadIndoor } = require('./load-indoor-modules.cjs');
const ts = require('typescript');
const { replay } = require('./replay-indoor-automation.cjs');
const { AUTOMATION, AUTOMATION_REVISION, coordinateAutomation, initialAutomation } = loadIndoor('indoor-automation');
const { initialDetector, updateDetector, revalidateEntry } = loadIndoor('entrance-detection');
const { initialIndoorProgress, updateIndoorProgress } = loadIndoor('indoor-progress');
const { positioningGraph, initialPosition, updatePosition } = loadIndoor('indoor-positioning');
const { entryAnchor, inferredRecovery } = loadIndoor('automation-evidence');
const { fromLocal } = loadIndoor('plan-alignment');

const span = (arcId, from, to) => ({ arcId, from, to });
const move = (at, spans, extra = {}) => ({ at, spans, uncertainty: 1, traveled: 0, onRoute: true, ...extra });
const hallway = [span('0:f', 0, 4), span('1:f', 0, 1), span('2:f', 0, 12)];
function drive(legs = hallway) {
  let state = initialAutomation();
  const events = [];
  return {
    step(now, extras) {
      const input = { scope: 'journey:revision:route:sensor', now, instruction: 0, boundary: 1,
        kind: 'horizontal', legs, eligible: true, ...extras };
      const before = state;
      const result = coordinateAutomation(before, input);
      state = result.state;
      events.push({ at: now, channel: 'decision', data: { before, input, action: result.action,
        reason: result.reason, announce: result.announce } });
      return result;
    },
    replay: () => replay(JSON.parse(JSON.stringify({ format: 'mapqp-automatic-journey-1', algorithm: AUTOMATION_REVISION,
      thresholds: AUTOMATION, events }))),
  };
}

test('unified opt-in is off by default and shared across navigation modes, then turns off without mutating the journey', () => {
  function store(development) {
    const exports = {};
    vm.runInNewContext(compile('src/indoor/automation-session.ts', ts.ModuleKind.CommonJS),
      { exports, __DEV__: development, performance: { now: () => 100 }, require: () => loadIndoor('indoor-automation') });
    return exports;
  }
  const { automationSession, automationTrace } = store(true);
  const screens = { standard: [], accessible: [] };
  const mountsStandard = automationSession.subscribe(() => screens.standard.push(automationSession.get()));
  assert.equal(automationSession.get(), false);
  automationTrace.start();
  automationSession.set(true);
  mountsStandard();
  screens.accessible.push(automationSession.get());
  automationSession.subscribe(() => screens.accessible.push(automationSession.get()));
  const journey = { id: 1, phase: 'indoor' };
  automationSession.set(false);
  automationTrace.stop();
  assert.deepEqual(screens, { standard: [true], accessible: [true, false] });
  assert.deepEqual(journey, { id: 1, phase: 'indoor' });
  assert.equal(automationTrace.get().count, 3);
  automationTrace.discard();
  assert.equal(automationTrace.get().count, 0);
  const production = store(false).automationSession;
  production.set(true);
  assert.equal(production.get(), true);
});

test('ordered crossing advances consecutive short instructions on distinct movement and preserves uncertainty', () => {
  const coordinator = drive();
  assert.equal(coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) }).action, undefined);
  const crossing = move(200, [span('0:f', 2, 4), span('1:f', 0, 1), span('2:f', 0, 2)]);
  const first = coordinator.step(200, { observation: crossing });
  assert.equal(first.action.kind, 'advance');
  assert.equal(first.action.uncertainty, 1);
  assert.equal(coordinator.step(201, { instruction: 1, boundary: 2, observation: crossing }).action, undefined);
  assert.equal(coordinator.step(300, { instruction: 1, boundary: 2,
    observation: move(300, [span('2:f', 2, 4)], { uncertainty: 1.2 }) }).action.uncertainty, 1.2);
  assert.deepEqual(coordinator.replay().actions, { advance: 2 });
});

test('a location correction synchronizes the current corridor without counting it as walking', () => {
  const coordinator = drive([span('0:f', 0, 10), span('1:f', 0, 10)]);
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) });
  const correction = { sequence: 1, arcId: '0:f', from: 2, to: 3, at: 150 };
  const adjusted = coordinator.step(150, { locationCorrection: correction });
  assert.equal(adjusted.action, undefined);
  assert.equal(adjusted.state.offset, 3);
  assert.equal(adjusted.state.observations, 0);
  assert.equal(coordinator.step(200, { locationCorrection: correction,
    observation: move(200, [span('0:f', 3, 5)]) }).action, undefined);
  const crossing = coordinator.step(300, { locationCorrection: correction,
    observation: move(300, [span('0:f', 5, 10), span('1:f', 0, 2)]) });
  assert.equal(crossing.action.kind, 'advance');
});

test('a correction cannot jump to a different route occurrence or across an instruction boundary', () => {
  for (const correction of [
    { sequence: 1, arcId: '1:f', from: 2, to: 3, at: 150 },
    { sequence: 1, arcId: '0:f', from: 8, to: 9, at: 150 },
    { sequence: 1, arcId: '0:f', from: 2, to: 10, at: 150 },
  ]) {
    const coordinator = drive([span('0:f', 0, 10), span('1:f', 0, 10)]);
    coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) });
    const result = coordinator.step(150, { locationCorrection: correction });
    assert.equal(result.action, undefined);
    assert.equal(result.state.offset, 2);
  }
});

test('a step batched with a later location correction is matched before the cursor is rebased', () => {
  const coordinator=drive([span('0:f',0,10),span('1:f',0,10)]);
  const correction={sequence:1,arcId:'0:f',from:2,to:3,at:150};
  const batched=coordinator.step(150,{locationCorrection:correction,observation:move(100,[span('0:f',0,2)])});
  assert.equal(batched.action,undefined);
  assert.equal(batched.state.offset,3);
  assert.equal(batched.state.observations,0);
  coordinator.step(200,{locationCorrection:correction,observation:move(200,[span('0:f',3,5)])});
  assert.equal(coordinator.step(300,{locationCorrection:correction,
    observation:move(300,[span('0:f',5,10),span('1:f',0,2)])}).action.kind,'advance');
});

test('stale observations, disabled automation, and new sensor scopes cannot advance from prior crossings', () => {
  const coordinator = drive();
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) });
  const crossing = move(200, [span('0:f', 2, 4), span('1:f', 0, 1), span('2:f', 0, 2)]);
  assert.equal(coordinator.step(200, { eligible: false, observation: crossing }).action, undefined);
  assert.equal(coordinator.step(5000, { observation: crossing }).action, undefined);
  assert.equal(coordinator.step(5100, { scope: 'manual-correction', observation: move(5100, crossing.spans) }).action, undefined);
});

test('repeated directed edges and a genuine reversal require the current occurrence', () => {
  const legs = [span('0:f', 0, 4), span('0:r', 0, 4), span('0:f', 0, 4)];
  const coordinator = drive(legs);
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 3)]) });
  assert.equal(coordinator.step(200, { observation: move(200, [span('0:f', 3, 4), span('0:f', 0, 3)]) }).action, undefined);
  const ordered = drive(legs);
  ordered.step(100, { observation: move(100, [span('0:f', 0, 3)]) });
  assert.equal(ordered.step(200, { observation: move(200, [span('0:f', 3, 4), span('0:r', 0, 2)]) }).action.kind, 'advance');
});

test('lookahead uses distance along the ordered route and abstains outside the provisional window', () => {
  const coordinator = drive([span('0:f', 0, 12), span('1:f', 0, 5)]);
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 3)]) });
  assert.equal(coordinator.step(200, { observation: move(200, [span('0:f', 3, 5)]) }).announce, true);
  assert.equal(coordinator.step(300, { observation: move(300, [span('0:f', 5, 9)]) }).announce, false);
});

test('a stationary elevator, competing landings, and incorrect floor hypotheses leave confirmation manual', () => {
  const coordinator = drive([span('0:f', 0, 4)]);
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) });
  coordinator.step(200, { observation: move(200, [span('0:f', 2, 4)]) });
  assert.equal(coordinator.step(300, { kind: 'board', instruction: 1, vertical: { connector: 'E2', moved: true } }).action.kind, 'board');
  const floor = { connector: 'E2', moved: true, candidateFloor: '4' };
  assert.equal(coordinator.step(400, { kind: 'floor', instruction: 2, vertical: floor }).action, undefined);
  const landing = { floor: '3', connector: 'E2', unique: true, independentlyMatched: true, at: 500, uncertainty: 1.8 };
  for (const hypothesis of [landing, { ...landing, floor: '4', unique: false }, { ...landing, floor: '4', connector: 'E1' },
    { ...landing, floor: '4', independentlyMatched: false }]) {
    assert.equal(coordinator.step(500, { kind: 'floor', instruction: 2, vertical: { ...floor, landing: hypothesis } }).action, undefined);
  }
  const exited = coordinator.step(600, { kind: 'floor', instruction: 2, vertical: { ...floor, candidateFloor: '5',
    landing: { ...landing, floor: '5', at: 600 } } }).action;
  assert.deepEqual([exited.kind, exited.floor, exited.uncertainty], ['land', '5', 1.8]);
});

test('a doorway needs an ordered approach, low uncertainty, separation and dwell', () => {
  const coordinator = drive([span('0:f', 0, 4)]);
  const arrival = { doorway: 'door', isolated: true, finalArc: '0:f' };
  coordinator.step(100, { observation: move(100, [span('0:f', 0, 2)]) });
  const observation = move(200, [span('0:f', 2, 4)]);
  coordinator.step(200, { observation });
  const options = { kind: 'arrive', instruction: 1, observation };
  assert.equal(coordinator.step(1900, { ...options, arrival }).action, undefined);
  assert.equal(coordinator.step(2300, { ...options, arrival: { ...arrival, isolated: false } }).action, undefined);
  assert.equal(coordinator.step(2400, { ...options, arrival }).action.doorway, 'door');
});

test('automatic reroute uses a stronger, repeated off-route signal and clears the obsolete route on failure', () => {
  const coordinator = drive();
  for (let at = 100; at <= 6100; at += 2000) {
    assert.equal(coordinator.step(at, { observation: move(at, [span('7:f', 0, 1)],
      { onRoute: false, traveled: at / 1000 }) }).action, undefined);
  }
  const evidence = coordinator.step(8100, { observation: move(8100, [span('7:f', 0, 1)],
    { onRoute: false, traveled: 8.1 }) }).action;
  assert.equal(evidence.kind, 'reroute');
  const { destination, route, instructions, nodes } = progressFixture();
  let progress = updateIndoorProgress(initialIndoorProgress(destination), { type: 'route', route, instructions });
  progress = updateIndoorProgress(progress, { type: 'automatic-recalculate', generation: progress.generation, revision: 'rev',
    evidence, anchor: { nodeId: 'a', uncertaintyMeters: 1.6 }, location: { node: nodes[0], label: 'Estimated location' } });
  assert.equal(progress.journey, undefined);
  assert.equal(progress.recovery.policy, route.options);
  const request = progress.recovery;
  progress = updateIndoorProgress(progress, { type: 'recalculated', request, outcome: { failure: { status: 'disconnected' } } });
  assert.equal(progress.failure.status, 'disconnected');
  assert.equal(progress.correcting, true);
  assert.equal(updateIndoorProgress(progress, { type: 'back-from-correction' }).journey, undefined);
});

function progressFixture() {
  const nodes = ['a', 'b', 'c'].map(id => ({ id, floor: '1' }));
  const destination = { kind: 'room', buildingId: 'synthetic', roomId: 'test' };
  const route = { revision: 'rev', options: { mode: 'avoid-stairs', allowUnverified: false },
    origin: { node: nodes[0] }, destination: { requested: destination, node: nodes[2] } };
  const instructions = nodes.slice(1).map((to, id) => ({ id, to, kind: 'walk', completedTraversals: id + 1 }));
  return { nodes, destination, route, instructions };
}

test('manual confirmation invalidates competing progress and automatic progress never confirms a location', () => {
  const { destination, route, instructions, nodes } = progressFixture();
  const start = updateIndoorProgress(initialIndoorProgress(destination), { type: 'route', route, instructions });
  const automatic = { type: 'automatic', generation: start.generation,
    evidence: { kind: 'advance', scope: 'session', instruction: 0, at: 100, uncertainty: 1.6 } };
  const advanced = updateIndoorProgress(start, automatic);
  assert.equal(advanced.journey.next, 1);
  assert.equal(advanced.journey.lastManual, nodes[0]);
  assert.equal(advanced.journey.anchorEpoch, start.journey.anchorEpoch);
  const manual = updateIndoorProgress(start, { type: 'confirm', generation: start.generation, instructionId: 0, nodeId: 'b' });
  assert.equal(manual.journey.lastManual, nodes[1]);
  assert.equal(updateIndoorProgress(manual, automatic), manual);
  const correcting = updateIndoorProgress(start, { type: 'correct' });
  assert.equal(updateIndoorProgress(correcting, automatic), correcting);
});

test('entrance evidence is revalidated at handoff and supporting steps carry uncertainty into the estimate', () => {
  const origin = { lat0: 42, lng0: -71 };
  const gate = { entranceId: 'entrance', lat: 42, lng: -71, inward: { x: 1, y: 0 } };
  let detector = initialDetector('1:entrance', [gate]);
  let now = 1000, total = 0;
  for (let east = -16; east <= 8; east++) {
    const point = fromLocal(origin, { x: east, y: 0 });
    detector = updateDetector(detector, { type: 'steps', total: total++, at: now - 50 });
    detector = updateDetector(detector, { type: 'fix', fix: { latitude: point.lat, longitude: point.lng, accuracy: 4,
      timestamp: now, receivedAt: now } });
    now += 1000;
  }
  detector = updateDetector(detector, { type: 'steps', total: total++, at: now });
  const entry = revalidateEntry(detector, 'entrance', now);
  assert.ok(entry);
  assert.equal(entry.stepsSinceReading, 1);
  assert.equal(revalidateEntry(detector, 'entrance', now + 8000), undefined);
  const nodes = [0, 30].map((x, index) => ({ id: index ? 'b' : 'a', floor: '1', kind: 'hallway', access: 'public',
    ...fromLocal(origin, { x, y: 0 }) }));
  const pkg = { buildingId: 'synthetic', revision: 'rev', nodes,
    edges: [{ kind: 'walk', from: 'a', to: 'b', access: 'public', accessibility: 'accessible' }] };
  const graph = positioningGraph(pkg, '1', { allowUnverified: false, mode: 'avoid-stairs' });
  const anchor = entryAnchor(entry, graph, 'a');
  assert.ok(anchor.offsetMeters > 7);
  assert.ok(anchor.uncertaintyMeters >= 5);
  const position = updatePosition(graph, initialPosition(), { type: 'anchor', at: 100, anchor });
  assert.equal(position.total, 0);
  assert.equal(position.uncertaintyMeters, anchor.uncertaintyMeters);
  const recovery = inferredRecovery(pkg, graph, { ...position, status:'estimated', needsAnchor:false,
    estimate:{ floorId:'1', point:entry.inside } });
  assert.equal(recovery.endpoint.direction, undefined);
  assert.equal(recovery.anchor.edge.edgeIndex, 0);
  assert.equal(recovery.anchor.uncertaintyMeters, position.uncertaintyMeters);
});

test('synthetic journey traverses a connector and reaches its doorway only with independent qualifying evidence', () => {
  const coordinator = drive();
  const legs = [span('0:f', 3, 7)];
  const start = { legs, scope: 'journey:rev:outdoor-handoff:1' };
  coordinator.step(100, { ...start, observation: move(100, [span('0:f', 3, 5)]) });
  assert.equal(coordinator.step(200, { ...start, observation: move(200, [span('0:f', 5, 7)]) }).action.kind, 'advance');
  assert.equal(coordinator.step(300, { ...start, kind: 'board', instruction: 1,
    vertical: { moved: true, connector: 'e2' } }).action.kind, 'board');
  const floor = { ...start, kind: 'floor', instruction: 2 };
  assert.equal(coordinator.step(6500, { ...floor, vertical: { moved: true, connector: 'e2', candidateFloor: '4' } }).action, undefined);
  const arrivedFloor = coordinator.step(7200, { ...floor, vertical: { moved: true, connector: 'e2', candidateFloor: '4',
    landing: { at: 7200, connector: 'e2', floor: '4', independentlyMatched: true, unique: true, uncertainty: 1.2 } } }).action;
  assert.equal(arrivedFloor.kind, 'land');
  const exit = { legs: [span('3:f', 0, 4)], instruction: 3, scope: 'journey:rev:inferred-landing:2' };
  coordinator.step(7500, { ...exit, observation: move(7500, [span('3:f', 0, 2)], { uncertainty: arrivedFloor.uncertainty }) });
  const observation = move(7800, [span('3:f', 2, 4)], { uncertainty: 1.35 });
  assert.equal(coordinator.step(7800, { ...exit, observation }).action.kind, 'advance');
  assert.equal(coordinator.step(9900, { ...exit, kind: 'arrive', instruction: 4, observation,
    arrival: { doorway: 'd401', isolated: true, finalArc: '3:f' } }).action.doorway, 'd401');
  assert.deepEqual(coordinator.replay().actions, { advance: 2, board: 1, land: 1, arrive: 1 });
});

test('routine confirmations keep the positioning anchor; an explicit waypoint or floor confirmation moves it', () => {
  // Recorded pattern: instructions 0-3 were confirmed within 3.4 s while walking, as catch-up rather than a location fix.
  const { destination, route, instructions, nodes } = progressFixture();
  const start = updateIndoorProgress(initialIndoorProgress(destination), { type: 'route', route, instructions });
  const epoch = start.journey.anchorEpoch;
  const caught = updateIndoorProgress(start, { type: 'confirm', generation: start.generation, instructionId: 0, nodeId: 'b' });
  assert.equal(caught.journey.confirmed, nodes[1]);
  assert.equal(caught.journey.anchorEpoch, epoch);
  assert.equal(caught.journey.anchorTraversal, start.journey.anchorTraversal);
  // A stale or mismatched waypoint statement is ignored.
  assert.equal(updateIndoorProgress(caught, { type: 'reanchor', generation: caught.generation, nodeId: 'a' }), caught);
  assert.equal(updateIndoorProgress(caught, { type: 'reanchor', generation: caught.generation + 1, nodeId: 'b' }), caught);
  const stated = updateIndoorProgress(caught, { type: 'reanchor', generation: caught.generation, nodeId: 'b' });
  assert.equal(stated.journey.anchorEpoch, epoch + 1);
  assert.equal(stated.journey.anchorTraversal, 1);
  assert.equal(stated.journey.anchorNode, nodes[1]);
  assert.equal(stated.journey.lastManual, nodes[1]);
  assert.equal(stated.journey.next, caught.journey.next);
  const vertical = { ...progressFixture(), instructions: [{ id: 0, to: { id: 'b', floor: '2' }, kind: 'floor', completedTraversals: 1 }] };
  const before = updateIndoorProgress(initialIndoorProgress(destination), { type: 'route', route, instructions: vertical.instructions });
  const landed = updateIndoorProgress(before, { type: 'confirm', generation: before.generation, instructionId: 0, nodeId: 'b' });
  assert.equal(landed.journey.anchorEpoch, before.journey.anchorEpoch + 1);
  assert.equal(landed.journey.anchorNode.id, 'b');
});
