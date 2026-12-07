const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 };
function moduleSource(file) {
  return ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils', file), 'utf8'), { compilerOptions }).outputText;
}
function loadRouting(data) {
  const directions = { exports: {} };
  vm.runInNewContext(moduleSource('navigation-directions.ts'), directions);
  function requireStub(id) {
    if (id === './navigation-directions') return directions.exports;
    throw new Error(`Unexpected import: ${id}`);
  }
  requireStub.context = (directory) => {
    const context = () => data;
    context.keys = () => directory === '../data' ? ['./building.json'] : [];
    return context;
  };
  const routing = { exports: {}, require: requireStub };
  vm.runInNewContext(moduleSource('indoor-routing.ts'), routing);
  return routing.exports;
}

function corridorFixture() {
  const meters = (x, y) => [y / 111320, x / 111320];
  const nodes = [['west', ...meters(0, 0)], ['h1', ...meters(10, 0)],
    ['h2', ...meters(20, 0)], ['h3', ...meters(30, 0)], ['east', ...meters(40, 0)],
    ['d1', ...meters(10, 2)], ['d2', ...meters(20, 2)], ['target', ...meters(30, 2)],
    ['opposite', ...meters(20, -2)]];
  const nodeDetails = Object.fromEntries(nodes.map(([id]) => [id, { floor: 'f', kind: id.startsWith('d') || ['target', 'opposite'].includes(id) ? 'door' : 'hallway' }]));
  const rooms = ['d1', 'd2', 'target', 'opposite'].map((id) => ({ id, name: id, floor: 'f', doors: [id] }));
  const connections = {
    west: [{ to: 'h1', kind: 'walk' }], h1: [{ to: 'h2', kind: 'walk' }, { to: 'd1', kind: 'door' }],
    h2: [{ to: 'h3', kind: 'walk' }, { to: 'd2', kind: 'door' }, { to: 'opposite', kind: 'door' }],
    h3: [{ to: 'east', kind: 'walk' }, { to: 'target', kind: 'door' }],
  };
  return { schemaVersion: 1, buildingId: 'test', name: 'Test', floors: [{ id: 'f', label: 'Floor 1' }],
    nodes, nodeDetails, rooms, connections, entrances: [{ node: 'west' }, { node: 'east' }] };
}

test('door count and side depend on the approach direction', () => {
  const data = corridorFixture();
  const routing = loadRouting(data);
  const route = (id) => {
    const node = data.nodes.find(([name]) => name === id);
    return routing.getIndoorRoomRoute('test', 'target', { latitude: node[1], longitude: node[2] }, false, 5);
  };
  const fromWest = route('west');
  assert.match(fromWest.indoor.directions.at(-1).instruction, /enter the 3rd door on your left/);
  assert.equal(fromWest.indoor.entryPointIndex, 4);
  const fromEast = route('east');
  assert.match(fromEast.indoor.directions.at(-1).instruction, /enter the 1st door on your right/);
});

test('doors beyond the destination are not counted', () => {
  const data = corridorFixture();
  data.nodes.push(['later', 2 / 111320, 32 / 111320]);
  data.nodeDetails.later = { floor: 'f', kind: 'door' };
  data.rooms.push({ id: 'later', name: 'later', floor: 'f', doors: ['later'] });
  data.connections.h3.push({ to: 'later', kind: 'door' });
  const result = loadRouting(data).getIndoorRoomRoute('test', 'target', { latitude: 0, longitude: 0 }, false, 1);
  assert.match(result.indoor.directions.at(-1).instruction, /3rd door on your left/);
});

test('degree-style turns retain the door instruction', () => {
  const context = { exports: {} };
  vm.runInNewContext(moduleSource('navigation-directions.ts'), context);
  const step = { instruction: 'Turn left, then enter the 3rd door on your left',
    pointIndex: 1, turnDegrees: -90, continuation: 'then enter the 3rd door on your left' };
  assert.equal(context.exports.formatDirectionInstruction(step, 'degrees'),
    'Turn left 90°, then enter the 3rd door on your left');
});

test('combined directions preserve the floor-aware step and final arrival', () => {
  const context = { exports: {} };
  vm.runInNewContext(moduleSource('navigation-directions.ts'), context);
  // The same coordinates occur on multiple floors; the indoor point index
  // must remain the later occurrence rather than the outdoor occurrence.
  const geometry = [[0, 0], [0, 0.001], [0, 0.002], [0, 0.001], [0.001, 0.001]];
  const navigation = geometry.map((coordinate) => ({ coordinate, connectionCount: 2 }));
  const steps = context.exports.generateRouteDirections(geometry, navigation, {
    entryPointIndex: 2, directions: [{ pointIndex: 3, instruction: 'Take the elevator to Floor 3' }],
  });
  assert.equal(steps.length, 2);
  assert.equal(steps[0].pointIndex, 3);
  assert.equal(steps[0].instruction, 'Take the elevator to Floor 3');
  assert.equal(steps[1].pointIndex, 4);
  assert.equal(steps[1].instruction, 'Arrive at destination');
});

test('consecutive elevator and stair edges describe the final floor once', () => {
  for (const kind of ['elevator', 'stairs']) {
    const data = corridorFixture();
    data.floors = [{ id: 'one', label: 'Floor 1' }, { id: 'two', label: 'Floor 2' }, { id: 'f', label: 'Floor 3' }];
    data.nodes.push(['e1', -0.0001, 0], ['e2', -0.0001, 0], ['e3', -0.0001, 0]);
    data.nodeDetails.e1 = { floor: 'one', kind, name: kind === 'elevator' ? 'Elevator E1' : 'Stair A' };
    data.nodeDetails.e2 = { floor: 'two', kind, name: data.nodeDetails.e1.name };
    data.nodeDetails.e3 = { floor: 'f', kind, name: data.nodeDetails.e1.name };
    data.connections.e1 = [{ to: 'e2', kind }];
    data.connections.e2 = [{ to: 'e3', kind }];
    data.connections.e3 = [{ to: 'west', kind: 'walk' }];
    data.entrances = [{ node: 'e1' }];
    const result = loadRouting(data).getIndoorRoomRoute('test', 'target', { latitude: -0.0001, longitude: 0 }, false, 5);
    assert.equal(result.indoor.floorChanges.length, 1);
    assert.equal(result.indoor.floorChanges[0].pointIndex, 4);
    assert.match(result.indoor.floorChanges[0].instruction, new RegExp(`Take the ${kind === 'elevator' ? 'elevator' : 'stairs'} .* to Floor 3`));
  }
});

test('Unity Hall room directions retain mapped connector and room guidance', () => {
  const data = require('../src/data/unity-hall-route-points.json');
  const entrance = data.nodes.find(([id]) => id === data.entrances[0].node);
  const result = loadRouting(data).getIndoorRoomRoute('unity-hall', 'floor-4-room-454',
    { latitude: entrance[1], longitude: entrance[2] }, true, 10);
  assert.equal(result.indoor.floorChanges.length, 1);
  assert.match(result.indoor.floorChanges[0].instruction, /elevator .*Floor 4/);
  assert.match(result.indoor.directions.at(-1).instruction, /3rd door on your left.*454/);
  assert.ok(result.indoor.directions.every((step) => step.pointIndex >= 9 && step.pointIndex < 9 + result.geometry.length));
});
