// Equivalence of the shared indoor pipeline extraction. The automation and replacement-route effect bodies from
// Indoor Guidance before the extraction (fixtures/indoor-guidance-pre-pipeline.cjs, verbatim) and the current screen's
// effect bodies (read from src/app/indoor-guidance.tsx) run side by side on identical seeded input sequences. Every
// observable effect must match: status text, recorded decisions, dispatched progress actions, speech requests and
// cancellations, reroute validity and the coordinator memory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const legacy = require('./fixtures/indoor-guidance-pre-pipeline.cjs');

const { AUTOMATION, coordinateAutomation, initialAutomation } = loadIndoor('indoor-automation');
const { automationRoute, inferredRecovery } = loadIndoor('automation-evidence');
const { routeIndoors, resolveConfirmedIndoorOrigin } = loadIndoor('indoor-routing');
const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
const { initialIndoorProgress, updateIndoorProgress } = loadIndoor('indoor-progress');
const { positioningGraph } = loadIndoor('indoor-positioning');
const pipeline = loadIndoor('indoor-pipeline');
const { fromLocal } = loadIndoor('plan-alignment');

const screen = fs.readFileSync(path.join(__dirname, '../src/app/indoor-guidance.tsx'), 'utf8').replace(/\r\n/g, '\n');
function currentBody(start, end) {
  const a = screen.indexOf(start), b = screen.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `effect not found: ${start}`);
  return screen.slice(a + '  useEffect(() => {'.length, b);
}
const current = {
  automation: currentBody('  useEffect(() => {\n    const result = automationStep(', '  }, [automatic, recovery, state.automaticConflict'),
  reroute: currentBody('  useEffect(() => {\n    if (!recovery?.pending', '  }, [combined, pkg, recovery, scope, state.destination]);'),
};

const NAMES = ['automatic', 'autoState', 'autoMemory', 'blockedScope', 'rerouteAt', 'autoRerouteValidity', 'autoInvalidation',
  'recovery', 'state', 'setAutoStatus', 'journey', 'step', 'graph', 'evidenceRoute', 'active', 'arrived', 'reviewing', 'voice',
  'combined', 'journeyStore', 'positionAnchor', 'tracker', 'autoScope', 'suspendPosition', 'observation', 'performance',
  'changingFloors', 'floorSignal', 'coordinateAutomation', 'initialAutomation', 'recordAutomation', 'pkg', 'AUTOMATION',
  'inferredRecovery', 'resolveConfirmedIndoorOrigin', 'dispatch', 'describe', 'announced', 'automationSession',
  'automationStep', 'applyAutomationStatus', 'calculateRecovery', 'latest', 'AppState', 'routeIndoors', 'outdoorBuildings',
  'generateIndoorInstructions', 'scope', 'setTimeout', 'clearTimeout'];
const compileBody = body => new Function('env', `const { ${NAMES.join(', ')} } = env; return (() => {${
  ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText}})();`);
const versions = {
  legacy: { automation: compileBody(legacy.automation), reroute: compileBody(legacy.reroute) },
  current: { automation: compileBody(current.automation), reroute: compileBody(current.reroute) },
};

// A field-verified synthetic corridor with a junction and a side branch (not a real building).
const field = { source: 'field-verified', reference: 'Synthetic' };
const node = (id, x, y = 0, kind = 'hallway') => ({ id, floor: '1', kind, access: 'public',
  evidence: { access: field, accessibility: field }, ...fromLocal({ lat0: 42, lng0: -71 }, { x, y }) });
const edge = (from, to) => ({ from, to, kind: 'walk', access: 'public', accessibility: 'accessible',
  evidence: { access: field, accessibility: field } });
const pkg = { schemaVersion: 1, buildingId: 'pipe', name: 'Pipe', revision: 'pipe-1', outdoorBuildingName: 'Pipe',
  mapping: { status: 'field-verified', unresolved: [] }, floors: [{ id: '1', ordinal: 1, label: '1' }],
  nodes: [node('start', 0, 0, 'door'), node('a', 0, 2), node('j', 12, 2), node('b', 12, 14), node('side', 24, 2),
    node('finish', 12, 16, 'door')],
  edges: [edge('start', 'a'), edge('a', 'j'), edge('j', 'b'), edge('j', 'side'), edge('b', 'finish')], entrances: [],
  rooms: [{ id: 'start', name: 'S', number: 'S', floor: '1', doors: ['start'] },
    { id: 'finish', name: 'F', number: 'F', floor: '1', doors: ['finish'] }] };
const destination = { kind: 'room', buildingId: 'pipe', roomId: 'finish' };
const options = { mode: 'shortest-time', allowUnverified: false, elevatorWaitSeconds: 30 };

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const json = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'function' ? '[fn]' :
  item === Infinity ? 'Infinity' : item === -Infinity ? '-Infinity' : item));

// Generates one tick of screen inputs. The same seed gives the same inputs to both versions, except values derived
// from each version's own progress state (journey, step), which must stay identical if the versions agree.
function makeTick(random, now, progress, walk, profile, index) {
  const journey = progress.journey;
  // pick: a disturbance, scaled by the profile's noise; chance: a neutral choice.
  const pick = p => random() < p * profile.noise;
  const chance = p => random() < p;
  const vertical = pick(.08) ? (chance(.5) ? 'board' : 'floor') : undefined;
  const baseStep = journey?.instructions[journey.next];
  const step = baseStep && vertical ? { ...baseStep, kind: vertical, from: { ...baseStep.from, id: 'j' } } : baseStep;
  const offRoute = index % profile.period >= profile.offFrom && index % profile.period < profile.offTo || pick(.1);
  const advance = random() * 1.6;
  walk.traveled += advance;
  if (!offRoute) walk.offset = Math.min(walk.offset + advance, 27.99);
  const from = walk.reported;
  const legs = [['0:f', 0, 2], ['1:f', 2, 14], ['2:f', 14, 26], ['4:f', 26, 28]];
  const spans = [];
  for (const [arcId, start, end] of legs) {
    const a = Math.max(from, start), b = Math.min(walk.offset, end);
    if (b > a) spans.push({ arcId, from: a - start, to: b - start });
  }
  const sideOffset = 1 + random() * 10;
  const candidate = offRoute ? { arcId: chance(.8) ? '3:f' : '4:f', offset: chance(.8) ? sideOffset : 0,
    spans: [{ arcId: '3:f', from: sideOffset - 1, to: sideOffset }] } : { arcId: spans.at(-1)?.arcId ?? '0:f',
    offset: (spans.at(-1)?.to ?? 0), spans };
  const ambiguous = pick(.05);
  const uncertainty = pick(.1) ? 6 + random() * 3 : random() < .5 ? random() * 1.4 : random() * 4.5;
  const position = pick(.06) ? undefined : {
    candidates: ambiguous ? [candidate, { ...candidate, arcId: '3:r' }] : [candidate],
    needsAnchor: pick(.04), status: ambiguous ? 'ambiguous' : 'estimated', uncertaintyMeters: uncertainty,
  };
  const observation = pick(.1) ? undefined : { at: now - random() * (pick(.1) ? 5000 : 800), uncertainty,
    traveled: walk.traveled, onRoute: !offRoute };
  // The estimator reports movement since its last delivered observation.
  if (observation && position && !offRoute) walk.reported = walk.offset;
  const recovery = progress.recovery ?? (pick(.03) ? { inferred: chance(.5) ? {} : undefined, pending: chance(.5) } : undefined);
  return {
    automatic: !pick(.05), recovery, automaticConflict: progress.automaticConflict, journey, step,
    active: !pick(.04), arrived: !!journey?.arrived, reviewing: pick(.03), focused: !pick(.04), foreground: !pick(.03),
    store: pick(.04) ? { id: 'other', phase: 'indoor' } : { id: 'journey', phase: pick(.03) ? 'outdoor' : 'indoor' },
    combined: chance(.5) ? { id: 'journey' } : undefined, positionAnchor: pick(.05) ? undefined : { nodeId: 'start' },
    position, sensor: pick(.05) ? (chance(.5) ? 'denied' : 'unavailable') : 'available', observation,
    scope: `scope:${Math.floor(now / 45000)}`, suspendPosition: vertical === 'floor' || pick(.03),
    changingFloors: !!vertical, floorSignal: chance(.4) ? { verticalMovement: chance(.5), estimate: chance(.5) ? '2' : undefined } : undefined,
    speechAccepted: !pick(.2), manualConfirm: pick(.04), invalidate: pick(.03),
  };
}

function runVersion(name, seed, ticks) {
  const version = versions[name];
  const random = rng(seed);
  // Profiles: clean sequences reach advances, arrivals and lookahead; off-route stretches reach automatic reroutes;
  // noisy sequences exercise every pause and rejection.
  const kind = seed % 3;
  // Off-route stretches repeat with periods around the 30 s reroute cooldown (about 46 ticks).
  const profile = { noise: kind === 0 ? .15 : kind === 1 ? .3 : 1.5, period: kind === 1 ? 28 + seed % 40 : Infinity,
    offFrom: kind === 1 ? 6 + seed % 5 : Infinity, offTo: kind === 1 ? 26 + seed % 3 : Infinity };
  const route = routeIndoors(pkg, { origin: { kind: 'room', buildingId: 'pipe', roomId: 'start' }, destination, options });
  let progress = updateIndoorProgress(initialIndoorProgress(destination),
    { type: 'route', route, instructions: generateIndoorInstructions(route, pkg.floors) });
  const graph = positioningGraph(pkg, '1', route.options, 'finish');
  const log = [];
  let status = { status: 'Waiting for evidence', reason: '' };
  const refs = { autoState: { current: initialAutomation() }, blockedScope: { current: '' }, rerouteAt: { current: -Infinity },
    autoMemory: { current: pipeline.initialAutomationMemory() }, autoRerouteValidity: { current: undefined },
    autoInvalidation: { current: 0 }, announced: { current: '' } };
  let clock = 1000, automatic = true, tick;
  const walk = { offset: 0, reported: 0, traveled: 0 };
  const dispatch = action => {
    log.push(['dispatch', json(action)]);
    progress = updateIndoorProgress(progress, action);
  };
  const env = () => ({
    ...refs, automatic: tick.automatic, recovery: tick.recovery, state: progress,
    setAutoStatus: update => { status = typeof update === 'function' ? update(status) : update; log.push(['status', json(status)]); },
    journey: tick.journey, step: tick.step, graph, evidenceRoute: tick.journey ? automationRoute(pkg, graph, tick.journey) : undefined,
    active: tick.active, arrived: tick.arrived, reviewing: tick.reviewing,
    voice: { focused: tick.focused, foreground: tick.foreground, speech: {
      cancel: () => log.push(['cancel-speech']),
      request: (message, kind, current) => { log.push(['speech', message, kind, current(), tick.speechAccepted]); return tick.speechAccepted; },
    } },
    combined: tick.combined, journeyStore: { get: () => tick.store }, positionAnchor: tick.positionAnchor,
    tracker: { state: tick.position, sensor: tick.sensor }, autoScope: tick.scope, suspendPosition: tick.suspendPosition,
    observation: tick.observation, performance: { now: () => clock }, changingFloors: tick.changingFloors, floorSignal: tick.floorSignal,
    coordinateAutomation, initialAutomation, pkg, AUTOMATION, inferredRecovery, resolveConfirmedIndoorOrigin, dispatch,
    recordAutomation: (channel, data, live = true) => log.push(['record', channel, json(data), live]),
    describe: instruction => `say ${instruction.id}:${instruction.kind}`,
    automationSession: { get: () => automatic },
    automationStep: pipeline.automationStep, applyAutomationStatus: pipeline.applyAutomationStatus,
    calculateRecovery: pipeline.calculateRecovery,
    latest: { current: { focused: tick.focused, foreground: tick.foreground } }, AppState: { currentState: 'active' },
    routeIndoors, outdoorBuildings: [], generateIndoorInstructions, scope: tick.scope,
    setTimeout: callback => { callback(); return 0; }, clearTimeout: () => {},
  });
  for (let index = 0; index < ticks; index++) {
    clock += 300 + Math.floor(random() * 700);
    tick = makeTick(random, clock, progress, walk, profile, index);
    automatic = tick.automatic;
    // Screen actions outside the effects: a routine manual confirmation keeps coordinator progress (as in the screen);
    // an explicit invalidation resets it.
    if (tick.invalidate) {
      refs.autoInvalidation.current++;
      refs.autoState.current = initialAutomation();
      refs.autoMemory.current = { ...refs.autoMemory.current, automation: initialAutomation() };
      refs.autoRerouteValidity.current = undefined;
    }
    if (tick.manualConfirm && progress.journey && !progress.journey.arrived) {
      const next = progress.journey.instructions[progress.journey.next];
      progress = updateIndoorProgress(progress, { type: 'confirm', generation: progress.journey.generation,
        instructionId: next.id, nodeId: next.to.id });
      tick = { ...tick, journey: progress.journey, step: progress.journey.instructions[progress.journey.next] };
    }
    version.automation(env());
    if (progress.recovery?.pending) {
      tick = { ...tick, recovery: progress.recovery };
      if (random() < .5) version.reroute(env());
    }
    if (!progress.journey && !progress.recovery?.pending && random() < .3) {
      const again = routeIndoors(pkg, { origin: { kind: 'room', buildingId: 'pipe', roomId: 'start' }, destination, options });
      progress = updateIndoorProgress(progress, { type: 'route', route: again, instructions: generateIndoorInstructions(again, pkg.floors) });
      walk.offset = 0; walk.reported = 0;
    }
    const automation = name === 'legacy' ? refs.autoState.current : refs.autoMemory.current.automation;
    const blocked = name === 'legacy' ? refs.blockedScope.current : refs.autoMemory.current.blockedScope;
    const reroutedAt = name === 'legacy' ? refs.rerouteAt.current : refs.autoMemory.current.rerouteAt;
    log.push(['memory', json({ automation, blocked, reroutedAt, validity: refs.autoRerouteValidity.current,
      announced: refs.announced.current, status, next: progress.journey?.next, generation: progress.generation })]);
  }
  return log;
}

test('the extracted pipeline makes identical decisions to the pre-extraction screen effects across seeded sequences', () => {
  const totals = {};
  for (let seed = 1; seed <= 90; seed++) {
    const before = runVersion('legacy', seed, 160), after = runVersion('current', seed, 160);
    assert.deepEqual(after, before, `seed ${seed}`);
    for (const entry of before) {
      const key = entry[0] === 'dispatch' ? `dispatch:${entry[1].type}` : entry[0] === 'record' ? `record:${entry[1]}` : entry[0];
      totals[key] = (totals[key] ?? 0) + 1;
    }
  }
  // The sequences reach every branch that matters: advances, arrivals, conflicts, automatic reroutes and their
  // calculation, rejected reroutes, lookahead speech and speech cancellation.
  for (const key of ['dispatch:automatic', 'dispatch:automatic-conflict', 'dispatch:automatic-recalculate',
    'dispatch:recalculated', 'record:decision', 'record:reroute-rejected', 'record:reroute-calculation', 'speech', 'cancel-speech', 'status']) {
    assert.ok(totals[key] > 0, `${key} not exercised: ${JSON.stringify(totals)}`);
  }
  if (process.env.PIPELINE_TOTALS) console.log(totals);
  for (const [key, minimum] of [['dispatch:automatic-recalculate', 10], ['record:reroute-rejected', 10], ['dispatch:automatic', 20]]) {
    assert.ok(totals[key] >= minimum, `${key}: ${totals[key]}`);
  }
});

test('positioning gates match the screen rules for vertical transitions and inactive reasons', () => {
  const { positioningGates } = pipeline;
  const base = { automatic: false, positionEnabled: true, correcting: false, active: true, arrived: false, focused: true, foreground: true };
  assert.deepEqual(json(positioningGates({ ...base, step: { kind: 'board' } })),
    { changingFloors: true, suspendPosition: true, inactiveReason: 'vertical transition' });
  // With automation, boarding keeps positioning active until the floor change itself.
  assert.deepEqual(json(positioningGates({ ...base, automatic: true, step: { kind: 'board' } })),
    { changingFloors: true, suspendPosition: false });
  assert.equal(positioningGates({ ...base, step: { kind: 'walk' }, floorSignal: { verticalMovement: true } }).inactiveReason, 'vertical movement');
  assert.equal(positioningGates({ ...base, positionEnabled: false }).inactiveReason, 'positioning off');
  assert.equal(positioningGates({ ...base, correcting: true }).inactiveReason, 'location correction');
  assert.equal(positioningGates({ ...base, focused: false }).inactiveReason, 'screen not focused');
  assert.equal(positioningGates({ ...base, foreground: false }).inactiveReason, 'app not in foreground');
});

test('status updates keep a Paused message where the screen did and avoid identical replacements', () => {
  const { applyAutomationStatus } = pipeline;
  const paused = { status: 'Paused', reason: 'x' };
  assert.equal(applyAutomationStatus(paused, { status: 'Paused', reason: 'y', unlessPaused: true }), paused);
  assert.deepEqual(applyAutomationStatus(paused, { status: 'Active', reason: 'y' }), { status: 'Active', reason: 'y' });
  assert.equal(applyAutomationStatus(paused, { status: 'Paused', reason: 'x' }), paused);
  assert.equal(applyAutomationStatus(paused, undefined), paused);
});

test('the pipeline module has no React, Expo, sensor, speech or store imports', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/indoor/indoor-pipeline.ts'), 'utf8');
  assert.doesNotMatch(source, /from "(react|react-native|expo-[^"]*)"|automation-session|combined-journey|indoor-gps|raw-location/);
});
