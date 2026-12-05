// The synthetic simulator (scripts/sim/, SYNTHETIC: NOT FIELD VALIDATION): determinism, isolation of ground truth
// from estimator inputs, use of the app's real modules and shared pipeline, step reconciliation, report labelling,
// and separation of private Unity Hall output.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const core = require('./sim/core.cjs');
const B = require('./sim/buildings.cjs');
const W = require('./sim/world.cjs');
const D = require('./sim/drivers.cjs');
const R = require('./sim/run-simulation.cjs');

const hall = B.syntheticHall();
const scenario = id => B.GENERIC_SCENARIOS.find(item => item.id === id);
const strip = run => JSON.parse(JSON.stringify(run));

test('runs are reproducible for a seed and differ between seeds', () => {
  const a = D.runGuidanceScenario({ building: hall, scenario: scenario('l-turn'), condition: 'typical', seed: 7 });
  const b = D.runGuidanceScenario({ building: hall, scenario: scenario('l-turn'), condition: 'typical', seed: 7 });
  const c = D.runGuidanceScenario({ building: hall, scenario: scenario('l-turn'), condition: 'typical', seed: 8 });
  assert.deepEqual(strip(a), strip(b));
  assert.notDeepEqual(strip(a).samples, strip(c).samples);
  const f1 = D.runFloorScenario({ scenario: B.FLOOR_SCENARIOS[1], condition: 'typical', seed: 4, floorHeight: B.FLOOR_HEIGHT, profile: R.profileFor() });
  const f2 = D.runFloorScenario({ scenario: B.FLOOR_SCENARIOS[1], condition: 'typical', seed: 4, floorHeight: B.FLOOR_HEIGHT, profile: R.profileFor() });
  assert.deepEqual(strip(f1), strip(f2));
});

test('ground truth cannot reach an estimator input, and inputs carry only the app event fields', () => {
  const truth = W.walkTruth({ points: hall.points, path: ['W', 'c5'], condition: 'ideal', seed: 1 });
  assert.ok(Object.isFrozen(truth) && Object.isFrozen(truth.segments[0]));
  assert.throws(() => core.input({ type: 'anchor', at: 0, anchor: { nodeId: 'W', prior: truth.segments[0] } }, 'positioning'), /ground truth/);
  assert.throws(() => core.input({ type: 'steps', at: 0, total: 1, truth: 3 }, 'positioning'), /extra field truth/);
  assert.throws(() => core.input({ type: 'route', at: 0 }, 'positioning'), /unknown positioning input type route/);
  assert.throws(() => core.input({ type: 'anchor', at: 0, anchor: { nodeId: 'W', route: [] } }, 'positioning'), /anchor field route/);
  // Inputs are copies: an algorithm can never hold a reference into simulator state.
  const event = { type: 'steps', at: 1, total: 2 };
  assert.notEqual(core.input(event, 'positioning'), event);
  // Sensor streams contain only app event fields.
  for (const item of [...W.motionStream(truth, 'typical', 1, 0, 3000), ...W.stepStream(truth, 'typical', 1, 0, 9000)]) core.input(item, 'positioning');
});

test('the planned route is not positioning evidence: the same walk toward another destination gives identical estimates', () => {
  // Both routes share the walked corridor; only the destination differs.
  const walk = { ...scenario('straight-20') };
  const a = D.runGuidanceScenario({ building: hall, scenario: walk, condition: 'typical', seed: 3 });
  const b = D.runGuidanceScenario({ building: hall, scenario: { ...walk, destination: 'D40' }, condition: 'typical', seed: 3 });
  assert.equal(a.reroutes + b.reroutes, 0);
  const view = run => run.samples.filter(sample => sample.at < 20000).map(sample => [sample.at, sample.status, sample.uncertainty, sample.error]);
  assert.deepEqual(view(a), view(b));
});

test('the simulator drives the real modules and the shared pipeline, not copies of their logic', () => {
  const source = fs.readFileSync(path.join(__dirname, 'sim/drivers.cjs'), 'utf8');
  assert.match(source, /automationStep\(/);
  assert.match(source, /calculateRecovery\(/);
  assert.match(source, /positioningGates\(/);
  assert.doesNotMatch(source, /coordinateAutomation\(/, 'the coordinator is reached only through the pipeline');
  const coreSource = fs.readFileSync(path.join(__dirname, 'sim/core.cjs'), 'utf8');
  for (const module of ['indoor-positioning', 'indoor-floor-detection', 'entrance-detection', 'indoor-pipeline']) {
    assert.match(coreSource, new RegExp(`loadIndoor\\('${module}'\\)`));
  }
});

test('every observed step is reconciled, and each scenario family produces its expected kind of evidence', () => {
  for (const id of ['straight-10', 'early-turn', 'missed-early-turn', 'jog-cut']) for (const condition of R.CONDITIONS) {
    const run = D.runGuidanceScenario({ building: hall, scenario: scenario(id), condition, seed: 11 });
    assert.ok(run.reconciled, `${id} ${condition}`);
    assert.ok(run.steps.placed <= run.steps.admitted);
    assert.ok(run.steps.observed <= Math.ceil(run.truthSteps) + 6, 'no more counted steps than walked (plus the startup window)');
  }
  const early = D.runGuidanceScenario({ building: hall, scenario: scenario('early-turn'), condition: 'ideal', seed: 1 });
  assert.ok(early.actions.some(action => action.kind === 'advance' && action.correct));
  const missed = D.runGuidanceScenario({ building: hall, scenario: scenario('missed-early-turn'), condition: 'ideal', seed: 1 });
  assert.ok(missed.prompts.some(prompt => prompt.correct));
  const stationary = D.runFloorScenario({ scenario: B.FLOOR_SCENARIOS[2], condition: 'ideal', seed: 1, floorHeight: B.FLOOR_HEIGHT, profile: R.profileFor() });
  assert.equal(stationary.suggestions.length, 0);
  const past = D.runJourneyScenario({ building: hall, scenario: B.JOURNEY_SCENARIOS[1], condition: 'ideal', seed: 1 });
  assert.equal(past.falseProposals, 0);
});

test('reports are labelled synthetic, and Unity Hall output is written only under private/sim', () => {
  const result = R.simulate({ seeds: 1, building: 'synthetic', onlyGroups: ['straight'] });
  assert.equal(result.label, 'SYNTHETIC: NOT FIELD VALIDATION');
  assert.equal(result.unityHall, undefined);
  const text = R.markdown(result, 'test');
  assert.ok(text.startsWith('# SYNTHETIC: NOT FIELD VALIDATION'));
  assert.match(text, /must not be reported as field results/);
  const runner = fs.readFileSync(path.join(__dirname, 'sim/run-simulation.cjs'), 'utf8');
  assert.match(runner, /path\.join\(APP, 'private\/sim'\)/);
  assert.match(runner, /unityHall: undefined/, 'the generic report never contains Unity Hall results');
  const ignore = fs.readFileSync(path.join(__dirname, '../.gitignore'), 'utf8');
  assert.match(ignore, /^\/private\/$/m);
  assert.match(ignore, /^\/sim-output\/$/m);
});

test('no app source imports the simulator', () => {
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  for (const file of walk(path.join(__dirname, '../src')).filter(file => /\.(ts|tsx|js)$/.test(file))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /scripts\/sim|sim-output|NOT FIELD VALIDATION/, file);
  }
});

test('stationary phone handling does not place steps or trigger automatic actions', () => {
  for (const condition of R.CONDITIONS) {
    const run = D.runGuidanceScenario({ building: hall, scenario: scenario('standing-with-phone-handling'),
      condition, seed: 1000, capture: true });
    assert.equal(run.steps.placed, 0);
    assert.equal(run.actions.length, 0);
    assert.ok(run.sensorObservations.some(event => event.type === 'motion' && event.orientation === 1));
    assert.ok(run.reconciled);
  }
});

test('the restricted shortcut cannot enter the graph and a pressure gap is left unclassified', () => {
  const graph = core.modules.positioning.positioningGraph(hall.pkg, '1', D.OPTIONS);
  assert.ok(graph.observable.get('c41.5').some(arc => arc.to.id === 'staff'));
  assert.ok(!graph.outgoing.get('c41.5').some(arc => arc.to.id === 'staff'));
  const interrupted = B.FLOOR_SCENARIOS.find(item => item.id === 'elevator-interrupted');
  const run = D.runFloorScenario({ scenario: interrupted, condition: 'ideal', seed: 1000,
    floorHeight: B.FLOOR_HEIGHT, profile: R.profileFor() });
  assert.equal(run.stats.movements, 0);
  assert.equal(run.suggestions.length, 0);
});

const unity = R.unityHall();
test('the private combined simulation keeps confirmed floor exit and destination arrival manual', { skip: !unity?.combined }, () => {
  const run = D.runJourneyScenario({ building: unity.building, scenario: unity.combined, condition: 'ideal', seed: 1000 });
  assert.ok(run.indoor.reconciled);
  assert.ok(run.indoor.arrived);
  assert.ok(run.indoor.pressure.movements > 0);
  assert.ok(run.indoor.manualConfirmations > 0);
  assert.ok(!run.indoor.actions.some(action => action.kind === 'arrive'));
});
