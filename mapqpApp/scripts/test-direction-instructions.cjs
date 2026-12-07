const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../src/utils/map-logic.ts'), 'utf8');
const ast = ts.createSourceFile('map-logic.ts', source, ts.ScriptTarget.Latest, true);
const names = new Set(['deg2rad', 'getDistanceFromLatLonInMeters', 'formatDistance',
  'formatInstructionWithDistance', 'getDistanceToStepPoint']);
const functions = ast.statements.filter(s => ts.isFunctionDeclaration(s) && names.has(s.name.text)).map(s => s.getText(ast)).join('\n');
const context = { exports: {} };
vm.runInNewContext(ts.transpileModule(functions, {compilerOptions: {module: ts.ModuleKind.CommonJS}}).outputText, context);
const navigation = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/navigation-directions.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, navigation);
const logic = { ...context.exports, ...navigation.exports };
function fixture(scale) {
  const points = [[0,0], [0,0.00005], [0.00002868,0.00009096], [0.00007567,0.00010806], [0.0002,0.0002]]
    .map(p => p.map(v => v * scale));
  const geometry = [];
  for (let i = 0; i < points.length - 1; i++) {
    for (let j = 0; j < 10; j++) geometry.push(points[i].map((v, k) => v + (points[i+1][k] - v) * j / 10));
  }
  geometry.push(points.at(-1));
  return { geometry, navigation: points.map((coordinate, i) => ({coordinate, connectionCount: i === 1 || i === 2 ? 3 : 2})) };
}
test('nearby matching slight turns merge despite dense smoothed geometry', () => {
  const f = fixture(1);
  const steps = logic.generateDirections(f.geometry, f.navigation);
  assert.equal(steps.filter(s => s.instruction === 'Slight left').length, 1);
  assert.equal(steps.at(-1).instruction, 'Arrive at destination');
});
test('matching turns farther apart remain separate', () => {
  const f = fixture(10);
  assert.equal(logic.generateDirections(f.geometry, f.navigation).filter(s => s.instruction === 'Slight left').length, 2);
});
test('only the immediate step says now; future steps and arrival retain distances', () => {
  const format = logic.formatInstructionWithDistance;
  assert.equal(format('Slight left', 2), 'Slight left now');
  assert.equal(format('Slight left', 2, 'metric', false), 'Slight left in 2 m');
  assert.equal(format('Arrive at destination', 2, 'metric', false), 'You will arrive at your destination in 2 m');
  assert.equal(format('Arrive at destination', 2), 'You will arrive at your destination now');
  const geometry = [[0,0], [0,0.001], [0,0.002]];
  assert.ok(logic.getDistanceToStepPoint(geometry, 0, 2) > logic.getDistanceToStepPoint(geometry, 0, 1));
});

function turnFixture(degrees) {
  // Project meter offsets near campus, so tests exercise real latitude scaling.
  const latitude = 42.2744;
  const longitude = -71.8075;
  const radians = degrees * Math.PI / 180;
  const point = (east, north) => [latitude + north / 111320,
    longitude + east / (111320 * Math.cos(latitude * Math.PI / 180))];
  const geometry = [point(-20, 0), point(0, 0), point(20 * Math.cos(radians), -20 * Math.sin(radians))];
  return { geometry, navigation: geometry.map((coordinate, i) => ({coordinate, connectionCount: i === 1 ? 4 : 1})) };
}
test('straight paths and gentle left/right bends produce no maneuver row', () => {
  for (const angle of [0, 10, -10, 20, -20, 29, -29]) {
    const f = turnFixture(angle);
    const steps = logic.generateDirections(f.geometry, f.navigation);
    assert.equal(steps.length, 1, `Unexpected maneuver for ${angle} degree bend`);
    assert.equal(steps[0].instruction, 'Arrive at destination');
  }
});
test('meaningful slight turns and full turns still produce directions', () => {
  for (const [angle, expected] of [[35, 'Slight right'], [-35, 'Slight left'], [90, 'Turn right'], [-90, 'Turn left']]) {
    const f = turnFixture(angle);
    const steps = logic.generateDirections(f.geometry, f.navigation);
    assert.equal(steps[0].instruction, expected);
    assert.equal(steps.at(-1).instruction, 'Arrive at destination');
  }
});

test('sharp bends in an unbranched walkway are announced, but gentle bends are not', () => {
  for (const [angle, expected] of [[-52, 'Turn left'], [55, 'Turn right'], [-35, null], [35, null]]) {
    const f = turnFixture(angle);
    f.navigation[1].connectionCount = 2;
    const steps = logic.generateDirections(f.geometry, f.navigation);
    assert.equal(steps[0].instruction, expected ?? 'Arrive at destination');
  }
});

test('a duplicate route point does not create a false turn', () => {
  const f = turnFixture(90);
  f.geometry.splice(1, 0, f.geometry[0]);
  f.navigation.splice(1, 0, { coordinate: f.geometry[0], connectionCount: 3 });
  const steps = logic.generateDirections(f.geometry, f.navigation);
  assert.equal(steps.filter(step => step.instruction !== 'Arrive at destination').length, 1);
  assert.equal(steps[0].instruction, 'Turn right');
});

test('the Institute Park approach announces the left bend before the crosswalk right', async () => {
  const routing = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/routing.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, routing);
  const graph = require('../src/data/route-points.json');
  const buildings = require('../src/data/wpi-buildings.json');
  routing.exports.initRoutingGraph(graph, buildings);
  const start = graph.nodes.find(([id]) => id === 'institute-park-2');
  const entrance = buildings.find(building => building.name === 'Unity Hall').entrances[0];
  const route = await routing.exports.routeBetween({ latitude: start[1], longitude: start[2], label: 'Institute Park' },
    { ...entrance, label: 'Unity Hall' });
  const bend = graph.nodes.find(([id]) => id === 'institute-park-salisbury-street');
  const crossing = graph.nodes.find(([id]) => id === 'node_iiv720t');
  const findIndex = (node) => route.geometry.findIndex(([lat, lng]) => lat === node[1] && lng === node[2]);
  const steps = logic.generateDirections(route.geometry, route.navigationPath);
  const left = steps.find(step => step.pointIndex === findIndex(bend));
  const right = steps.find(step => step.pointIndex === findIndex(crossing));
  assert.equal(left?.instruction, 'Turn left toward the crosswalk');
  assert.equal(right?.instruction, 'Turn right toward the crosswalk');
  assert.ok(left.pointIndex < right.pointIndex);
  const startCrossing = graph.nodes.find(([id]) => id === 'node_v7ckxgd');
  assert.equal(steps.find(step => step.pointIndex === findIndex(startCrossing))?.instruction,
    'Turn left, then use the crosswalk');
});

test('a straight, multi-segment crossing is announced once', () => {
  const geometry = [[0, 0], [0, 0.0001], [0, 0.0002], [0, 0.0003], [0, 0.0004]];
  const navigation = geometry.map((coordinate, index) => ({
    coordinate, connectionCount: 2, roadCrossingToNext: index === 1 || index === 2,
  }));
  const steps = logic.generateDirections(geometry, navigation);
  assert.equal(steps.filter(step => step.instruction.includes('crosswalk')).length, 1);
  assert.equal(steps[0].instruction, 'Use the crosswalk');
  assert.equal(steps[0].pointIndex, 1);
});

test('crosswalk turns retain their wording in degree style', () => {
  const f = turnFixture(-90);
  f.navigation[1].roadCrossingToNext = true;
  const step = logic.generateDirections(f.geometry, f.navigation)[0];
  assert.equal(step.instruction, 'Turn left, then use the crosswalk');
  assert.equal(logic.formatDirectionInstruction(step, 'degrees'), 'Turn left 90°, then use the crosswalk');
  delete f.navigation[1].roadCrossingToNext;
  assert.equal(logic.generateDirections(f.geometry, f.navigation)[0].instruction, 'Turn left');
});

test('crossing edges survive routing in both directions and from partway across', async () => {
  const routing = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/routing.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, routing);
  routing.exports.initRoutingGraph({ nodes: [['left', 0, -0.0002], ['a', 0, 0], ['b', 0, 0.0002], ['right', 0, 0.0004]],
    connections: { left: ['a'], a: [{ to: 'b', roadCrossing: true }], b: ['right'] } }, []);
  const location = longitude => ({ latitude: 0, longitude, label: 'point' });
  for (const [from, to] of [[-0.0002, 0.0004], [0.0004, -0.0002], [0.0001, 0.0004]]) {
    const route = await routing.exports.routeBetween(location(from), location(to));
    const steps = logic.generateDirections(route.geometry, route.navigationPath);
    assert.equal(steps.filter(step => step.instruction.includes('crosswalk')).length, 1);
  }
  const noCrossing = await routing.exports.routeBetween(location(-0.0002), location(0));
  assert.ok(!logic.generateDirections(noCrossing.geometry, noCrossing.navigationPath)
    .some(step => step.instruction.includes('crosswalk')));
});
