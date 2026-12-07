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
  assert.equal(steps.length, 3);
  assert.equal(steps[0].pointIndex, 2);
  assert.equal(steps[0].instruction, 'Enter the building');
  assert.equal(steps[1].pointIndex, 3);
  assert.equal(steps[1].instruction, 'Take the elevator to Floor 3');
  assert.equal(steps[2].pointIndex, 4);
  assert.equal(steps[2].instruction, 'Arrive at destination');
});

test('the entrance instruction includes an indoor maneuver at the same point', () => {
  const context = { exports: {} };
  vm.runInNewContext(moduleSource('navigation-directions.ts'), context);
  const geometry = [[0, 0], [0, 0.001], [0.001, 0.001]];
  const navigation = geometry.map((coordinate) => ({ coordinate, connectionCount: 2 }));
  const indoor = { entryPointIndex: 1, directions: [{ pointIndex: 1, instruction: 'Take the elevator to Floor 3' }] };
  const steps = context.exports.generateRouteDirections(geometry, navigation, indoor);
  assert.equal(steps[0].pointIndex, 1);
  assert.equal(steps[0].instruction, 'Enter the building, then take the elevator to Floor 3');
  assert.equal(steps.filter((step) => step.pointIndex === 1).length, 1);
  const reroute = context.exports.generateRouteDirections(geometry, navigation, { ...indoor, requiresEntry: false });
  assert.equal(reroute[0].instruction, 'Take the elevator to Floor 3');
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

test('stair previews follow the selected path and survive floor reroutes', () => {
  const data = { schemaVersion: 1, buildingId: 'test', name: 'Test',
    floors: [{ id: 'f1', label: 'Floor 1' }, { id: 'f2', label: 'Floor 2' }, { id: 'f3', label: 'Floor 3' }],
    nodes: [['a', 0, 0], ['b', 0, 0.00001], ['c', 0, 0.00002], ['d', 0, 0.00003], ['end', 0, 0.00004]],
    nodeDetails: { a: { floor: 'f1' }, b: { floor: 'f2' }, c: { floor: 'f1' }, d: { floor: 'f3' }, end: { floor: 'f3' } },
    connections: { a: [{ to: 'b', kind: 'stairs' }], b: [{ to: 'c', kind: 'stairs' }],
      c: [{ to: 'd', kind: 'stairs' }], d: [{ to: 'end', kind: 'walk' }] },
    entrances: [{ node: 'a' }], rooms: [{ id: 'target', name: 'Target', floor: 'f3', doors: ['end'] }] };
  const routing = loadRouting(data);
  const start = { latitude: 0, longitude: 0 };
  const route = routing.getIndoorRoomRoute('test', 'target', start, false, 1);
  // Normalize objects from the VM context before comparing them.
  const normalize = (value) => JSON.parse(JSON.stringify(value));
  const floor1 = route.indoor.floorGeometry.find((floor) => floor.floorId === 'f1');
  assert.deepEqual(normalize(floor1.stairPreviews), [
    { floorId: 'f2', segmentIndex: 0, segment: [[0, 0], [0, 0.00001]] },
    { floorId: 'f3', segmentIndex: 1, segment: [[0, 0.00002], [0, 0.00003], [0, 0.00004]] },
  ]);
  const floor2 = route.indoor.floorGeometry.find((floor) => floor.floorId === 'f2');
  assert.deepEqual(normalize(floor2.stairPreviews), [
    { floorId: 'f1', segmentIndex: 0, segment: [[0, 0.00001], [0, 0.00002]] },
  ]);
  const recalculated = routing.getIndoorFloorRouteGeometry('test', 'target', 'f2',
    { latitude: 0, longitude: 0.00001 }, false);
  assert.deepEqual(normalize(recalculated.find((floor) => floor.floorId === 'f2').stairPreviews), normalize(floor2.stairPreviews));

  data.connections.a[0].kind = 'elevator';
  const elevator = loadRouting(data).getIndoorRoomRoute('test', 'target', start, false, 1);
  assert.equal(elevator.indoor.floorGeometry.find((floor) => floor.floorId === 'f1').stairPreviews.length, 1);
  assert.equal(elevator.indoor.floorGeometry.find((floor) => floor.floorId === 'f1').stairPreviews[0].floorId, 'f3');
});

test('Unity Hall stair fallback previews ascending and descending flights after rerouting', () => {
  const data = JSON.parse(JSON.stringify(require('../src/data/unity-hall-route-points.json')));
  for (const id of Object.keys(data.connections)) {
    data.connections[id] = data.connections[id].filter((edge) => edge.kind !== 'elevator');
  }
  const routing = loadRouting(data);
  const coordinate = (id) => {
    const node = data.nodes.find(([nodeId]) => nodeId === id);
    return { latitude: node[1], longitude: node[2] };
  };
  const entry = data.entrances[0].node;
  const initial = routing.getIndoorRoomRoute('unity-hall', 'floor-4-room-454', coordinate(entry), false, 1);
  assert.equal(initial.indoor.preferElevator, false);
  for (const [from, to] of [[1, 2], [2, 3], [3, 4]]) {
    const preview = initial.indoor.floorGeometry.find((floor) => floor.floorId === `floor-${from}`).stairPreviews[0];
    assert.equal(preview.floorId, `floor-${to}`);
    assert.ok(preview.segment.length >= 2, 'includes both sides of each stair transition');
    if (from === 2) assert.equal(preview.segment.length, 2, 'a single intermediate landing still has a preview');
  }
  const landing = initial.indoor.floorGeometry.find((floor) => floor.floorId === 'floor-2').stairPreviews[0].segment[0];
  const reroute = routing.getIndoorFloorRouteGeometry('unity-hall', 'floor-4-room-454', 'floor-2',
    { latitude: landing[0], longitude: landing[1] }, false);
  assert.equal(reroute.find((floor) => floor.floorId === 'floor-2').stairPreviews[0].floorId, 'floor-3');
  const descending = routing.getIndoorRoomRouteFromFloor('unity-hall', 'floor-2-room-200', 'floor-4',
    coordinate('floor-4-stop-a'), false, entry);
  assert.equal(descending.indoor.floorGeometry.find((floor) => floor.floorId === 'floor-4').stairPreviews[0].floorId, 'floor-3');
  const nextDown = descending.indoor.floorGeometry.find((floor) => floor.floorId === 'floor-3').stairPreviews[0];
  assert.equal(nextDown.floorId, 'floor-2');
  const downReroute = routing.getIndoorFloorRouteGeometry('unity-hall', 'floor-2-room-200', 'floor-3',
    { latitude: nextDown.segment[0][0], longitude: nextDown.segment[0][1] }, false);
  assert.equal(downReroute.find((floor) => floor.floorId === 'floor-3').stairPreviews[0].floorId, 'floor-2');
  const regularData = require('../src/data/unity-hall-route-points.json');
  const regularRouting = loadRouting(regularData);
  const elevator = regularRouting.getIndoorRoomRoute('unity-hall', 'floor-4-room-454', coordinate(entry), true, 1);
  assert.ok(elevator.indoor.floorGeometry.every((floor) => floor.stairPreviews.length === 0));
  const elevatorReroute = regularRouting.getIndoorFloorRouteGeometry('unity-hall', 'floor-4-room-454', 'floor-1', coordinate(entry), true);
  assert.ok(elevatorReroute.every((floor) => floor.stairPreviews.length === 0));
  const oneFloor = regularRouting.getIndoorRoomRouteFromFloor('unity-hall', 'floor-2-room-200', 'floor-1',
    coordinate('floor-1-stop-a'), false, entry);
  assert.equal(oneFloor.indoor.floorGeometry.find((floor) => floor.floorId === 'floor-1').stairPreviews[0].floorId, 'floor-2');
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

test('Unity Hall prefers an elevator from the first floor to upper floors', () => {
  const data = require('../src/data/unity-hall-route-points.json');
  const entrance = data.nodes.find(([id]) => id === 'unity-hall-entrance-floor-1');
  const start = { latitude: entrance[1], longitude: entrance[2] };
  const routing = loadRouting(data);
  for (const [floor, room] of [[3, 'floor-3-room-340'], [4, 'floor-4-room-454'], [5, 'floor-5-room-540']]) {
    for (const avoidStairs of [false, true]) {
      const route = routing.getIndoorRoomRoute('unity-hall', room, start, avoidStairs, 1);
      assert.match(route.indoor.floorChanges[0].instruction, new RegExp(`elevator .*Floor ${floor}`));
      const reroute = routing.getIndoorRoomRouteFromFloor('unity-hall', room, 'floor-1', start, avoidStairs, entrance[0]);
      assert.match(reroute.indoor.floorChanges[0].instruction, new RegExp(`elevator .*Floor ${floor}`));
    }
  }
  const stairStop = data.nodes.find(([id]) => id === 'floor-1-stop-a').slice(1);
  const elevatorStops = ['floor-1-stop-e1', 'floor-1-stop-e2'].map((id) => data.nodes.find(([nodeId]) => nodeId === id).slice(1));
  const pointsOnFloor = (avoidStairs) => routing.getIndoorFloorRouteGeometry(
    'unity-hall', 'floor-4-room-454', 'floor-1', start, avoidStairs,
  ).find((floor) => floor.floorId === 'floor-1').segments.flat();
  const contains = (points, coordinate) => points.some((point) => point[0] === coordinate[0] && point[1] === coordinate[1]);
  assert.ok(elevatorStops.some((stop) => contains(pointsOnFloor(false), stop)));
  assert.ok(elevatorStops.some((stop) => contains(pointsOnFloor(true), stop)));
  assert.ok(!contains(pointsOnFloor(true), stairStop));
});

test('elevator preference depends on floor difference and falls back when unavailable', () => {
  const data = { schemaVersion: 1, buildingId: 'test', name: 'Test', nodes: [], nodeDetails: {},
    floors: [], rooms: [], connections: {}, entrances: [{ node: 's1' }] };
  for (let floor = 1; floor <= 5; floor++) {
    // Reverse order and nonnumeric labels ensure floor ordinals drive the policy.
    data.floors.unshift({ id: `f${floor}`, ordinal: floor, label: `Level ${String.fromCharCode(64 + floor)}` });
    for (const [prefix, lng, kind] of [['s', 0, 'stairs'], ['e', 0.001, 'elevator'], ['d', 0.00001, 'door']]) {
      const id = `${prefix}${floor}`;
      data.nodes.push([id, floor * 0.00001, lng]);
      data.nodeDetails[id] = { floor: `f${floor}`, kind };
    }
    data.rooms.push({ id: `room${floor}`, name: `Room ${floor}`, floor: `f${floor}`, doors: [`d${floor}`] });
    data.connections[`s${floor}`] = [{ to: `e${floor}` }, { to: `d${floor}` }];
    if (floor < 5) {
      data.connections[`s${floor}`].push({ to: `s${floor + 1}`, kind: 'stairs' });
      data.connections[`e${floor}`] = [{ to: `e${floor + 1}`, kind: 'elevator' }];
    }
  }
  const route = (from, to, avoidStairs = false) => loadRouting(data).getIndoorRoomRouteFromFloor(
    'test', `room${to}`, `f${from}`, { latitude: from * 0.00001, longitude: 0 }, avoidStairs, 's1',
  );
  for (const [from, to] of [[1, 3], [1, 4], [1, 5], [2, 5], [5, 2]]) {
    assert.match(route(from, to).indoor.floorChanges[0].instruction, /elevator/);
  }
  for (const [from, to] of [[1, 2], [2, 4], [3, 1]]) {
    assert.match(route(from, to).indoor.floorChanges[0].instruction, /stairs/);
    assert.match(route(from, to, true).indoor.floorChanges[0].instruction, /elevator/);
  }
  const originalRoute = route(1, 4);
  assert.equal(originalRoute.indoor.preferElevator, true);
  const rerouted = route(2, 4);
  assert.equal(rerouted.indoor.preferElevator, false);
  const geometry = loadRouting(data).getIndoorFloorRouteGeometry(
    'test', 'room4', 'f2', { latitude: 0.00002, longitude: 0 }, false,
    originalRoute.indoor.preferElevator,
  ).find((floor) => floor.floorId === 'f2').segments.flat();
  assert.ok(geometry.some(([lat, lng]) => lat === 0.00002 && lng === 0.001),
    'the map continues to show the chosen elevator after entering an intermediate floor');
  const defaultGeometry = loadRouting(data).getIndoorFloorRouteGeometry(
    'test', 'room4', 'f2', { latitude: 0.00002, longitude: 0 }, false,
  ).find((floor) => floor.floorId === 'f2').segments.flat();
  assert.ok(!defaultGeometry.some(([lat, lng]) => lat === 0.00002 && lng === 0.001),
    'a new two-floor trip continues to prefer the shorter stair route');
  for (let floor = 1; floor < 5; floor++) delete data.connections[`e${floor}`];
  const fallback = route(1, 4);
  assert.match(fallback.indoor.floorChanges[0].instruction, /stairs/);
  assert.equal(fallback.indoor.preferElevator, false);
  assert.throws(() => route(1, 4, true), /No indoor route/);
});

test('a nearby staircase does not override a much shorter route to the room', () => {
  const point = (x, y) => [y / 111320, x / 111320];
  const nodes = [
    ['start', ...point(0, 0)], ['stairs1', ...point(1, 0)], ['stairs2', ...point(1, 0)],
    ['elevator1', ...point(0, 2)], ['elevator2', ...point(0, 2)],
    ['detour', ...point(20, 10)], ['door', ...point(0, 10)],
  ];
  const data = {
    schemaVersion: 1, buildingId: 'test', name: 'Test', nodes,
    floors: [{ id: 'one', label: 'Floor 1' }, { id: 'two', label: 'Floor 2' }],
    nodeDetails: {
      start: { floor: 'one', kind: 'entrance' }, stairs1: { floor: 'one', kind: 'stairs' },
      stairs2: { floor: 'two', kind: 'stairs' }, elevator1: { floor: 'one', kind: 'elevator' },
      elevator2: { floor: 'two', kind: 'elevator' }, detour: { floor: 'two', kind: 'hallway' },
      door: { floor: 'two', kind: 'door' },
    },
    connections: {
      start: [{ to: 'stairs1' }, { to: 'elevator1' }],
      stairs1: [{ to: 'stairs2', kind: 'stairs', seconds: 1 }],
      stairs2: [{ to: 'detour' }], detour: [{ to: 'door' }],
      elevator1: [{ to: 'elevator2', kind: 'elevator', seconds: 100 }],
      elevator2: [{ to: 'door' }],
    },
    entrances: [{ node: 'start' }], rooms: [{ id: 'room', name: 'Room', floor: 'two', doors: ['door'] }],
  };
  const result = loadRouting(data).getIndoorRoomRoute('test', 'room', { latitude: 0, longitude: 0 }, false, 1);
  assert.match(result.indoor.floorChanges[0].instruction, /elevator .*Floor 2|elevator to Floor 2/);
  assert.ok(result.duration >= 100, 'the connector estimate remains in the displayed duration');
});
