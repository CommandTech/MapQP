const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkSegment, registerTransform, generate } = require('./build-indoor-mapping.cjs');

const plan = {
  width: 60,
  height: 60,
  rgba(x, y) {
    const dark = x >= 29 && x <= 32 && Math.abs(y - 30) > 3;
    return dark ? [12, 12, 12, 255] : [255, 255, 255, 255];
  },
};

test('a walking edge cannot cross a solid wall, even when its endpoints are in free space', () => {
  assert.deepEqual(checkSegment(plan, [10, 20], [50, 20]), [29, 20]);
  assert.equal(checkSegment(plan, [10, 30], [50, 30]), null);
  assert.ok(checkSegment(plan, [10, 20], [50, 20], true, true));
});

test('a documented doorway can end on its threshold ink, but the exception is local', () => {
  assert.ok(checkSegment(plan, [10, 20], [30, 20]));
  assert.equal(checkSegment(plan, [10, 20], [30, 20], false, true), null);
  assert.ok(checkSegment(plan, [4, 4], [-10, 4], false, true));
});

test('numbered-plan registration round trips coordinates independently of geographic calibration', () => {
  const transform = registerTransform([1.4, 0.07, 12, -5]);
  const recovered = transform.inverse(transform.forward([60, 101]));
  assert.ok(Math.abs(recovered[0] - 60) < 1e-10);
  assert.ok(Math.abs(recovered[1] - 101) < 1e-10);
});

// Regression tests for the 2026-12-04 mapping corrections (Floor 2 junctions; Floors 1, 3 and 4 audit fixes). They read
// the private, Git-ignored Unity Hall package and are skipped where it is absent. They check geometry, not hard-coded
// coordinates. They cover all five floors, including Floor 5's shared open-area paths.
const fs = require('node:fs');
const path = require('node:path');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const privatePackage = path.join(__dirname, '../private/packages/unity-hall.json');
const skip = !fs.existsSync(privatePackage);
const loadPackage = () => require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(privatePackage, 'utf8')));
const { distanceMeters, toLocal, getPlanAlignment } = skip ? {} : loadIndoor('plan-alignment');
const CHECKED_FLOORS = ['floor-1', 'floor-2', 'floor-3', 'floor-4', 'floor-5'];

function floorGraph(pkg, floor) {
  const nodes = pkg.nodes.filter((node) => node.floor === floor);
  const ids = new Set(nodes.map(({ id }) => id));
  const edges = pkg.edges.filter(({ from, to }) => ids.has(from) && ids.has(to));
  const neighbours = new Map(nodes.map(({ id }) => [id, new Set()]));
  for (const { from, to } of edges) { neighbours.get(from).add(to); neighbours.get(to).add(from); }
  return { nodes, edges, neighbours, byId: new Map(nodes.map((node) => [node.id, node])) };
}
const roomEndpoint = (pkg, number) => ({ kind: 'room', buildingId: pkg.buildingId,
  roomId: pkg.rooms.find((entry) => entry.number === number).id });

test('All floors: hallway centerlines that meet share a junction node', { skip }, () => {
  const pkg = loadPackage();
  const nearMisses = [];
  for (const floor of CHECKED_FLOORS) {
    const { nodes, neighbours } = floorGraph(pkg, floor);
    const hallways = nodes.filter(({ kind }) => kind === 'hallway');
    for (let i = 0; i < hallways.length; i++) for (let j = i + 1; j < hallways.length; j++) {
      const [a, b] = [hallways[i], hallways[j]];
      if (!neighbours.get(a.id).has(b.id) && distanceMeters(a, b) < 0.5) nearMisses.push(`${a.id}/${b.id}`);
    }
  }
  assert.deepEqual(nearMisses, [], 'unconnected hallway nodes within 0.5 m of each other');
});

test('All floors: a joining path splits the hallway, doorway or area edge it meets instead of passing beside it', { skip }, () => {
  const pkg = loadPackage();
  const unsplit = [];
  for (const floor of CHECKED_FLOORS) {
    const { nodes, edges, byId } = floorGraph(pkg, floor);
    const general = edges.filter(({ kind }) => kind === 'walk' || kind === 'door');
    for (const node of nodes.filter(({ kind }) => kind === 'hallway')) {
      const frame = { lat0: node.lat, lng0: node.lng };
      for (const edge of general.filter(({ from, to }) => from !== node.id && to !== node.id)) {
        const a = toLocal(frame, byId.get(edge.from));
        const b = toLocal(frame, byId.get(edge.to));
        const [dx, dy] = [b.x - a.x, b.y - a.y];
        const t = -(a.x * dx + a.y * dy) / (dx * dx + dy * dy);
        if (t > 0.02 && t < 0.98 && Math.hypot(a.x + t * dx, a.y + t * dy) < 0.25) unsplit.push(`${node.id} on ${edge.from}-${edge.to}`);
      }
    }
  }
  assert.deepEqual(unsplit, [], 'hallway nodes lying inside another walking or doorway edge');
});

test('All floors: hallway dead ends stop outside stair and elevator drawings', { skip }, () => {
  const pkg = loadPackage();
  const { decodePng } = require('./derive-plan-calibration.cjs');
  const fills = [[216, 216, 216], [200, 208, 216]];
  const degree = new Map();
  for (const { from, to } of pkg.edges) for (const id of [from, to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const inside = [];
  for (const floor of pkg.floors.filter(({ id }) => CHECKED_FLOORS.includes(id))) {
    const alignment = getPlanAlignment(floor.plan);
    const image = decodePng(path.join(__dirname, '../private/floor-plans', `${floor.plan.asset}.png`));
    for (const node of pkg.nodes.filter((entry) => entry.floor === floor.id && entry.kind === 'hallway' && degree.get(entry.id) === 1)) {
      const [x, y] = alignment.latLngToPixel(node).map(Math.round);
      const [r, g, b] = image.rgba(x, y);
      if (fills.some(([R, G, B]) => Math.abs(r - R) <= 8 && Math.abs(g - G) <= 8 && Math.abs(b - B) <= 8)) inside.push(node.id);
    }
  }
  assert.deepEqual(inside, [], 'dead-end hallway nodes drawn inside a stairwell or elevator');
});

test('Floors 3 and 4: lobby doorways share the neighbouring approach and the Floor 4 north hallway ends at its junction', { skip }, () => {
  const pkg = loadPackage();
  const { routeIndoors } = loadIndoor('indoor-routing');
  const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
  const route = (from, to) => routeIndoors(pkg, { origin: roomEndpoint(pkg, from), destination: roomEndpoint(pkg, to),
    options: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 } });
  // Before: 7.3 m and 7.0 m with a turnaround; 435 to 484 was 5.2 m.
  for (const [from, to, limit] of [['340', '351', 2.5], ['351', '340', 2.5], ['440', '451', 3], ['451', '440', 3], ['435', '484', 4.8]]) {
    const result = route(from, to);
    assert.equal(result.status, 'route', `${from} -> ${to}`);
    assert.ok(result.horizontalMeters < limit, `${from} -> ${to}: ${result.horizontalMeters.toFixed(2)} m`);
    const steps = generateIndoorInstructions(result, pkg.floors);
    assert.ok(!steps.some((step) => step.direction === 'Turn around'), `${from} -> ${to}: no turnaround`);
    assert.equal(steps.at(-1).completedTraversals, result.legs.flatMap((leg) => leg.traversals).length);
  }
  assert.ok(pkg.mapping.unresolved.some((entry) => entry.floor === 'floor-1' && /dotted/i.test(entry.reason)),
    'the unverified Floor 1 upper-hallway dotted line is documented');
});

test('Floor 2: Room 235 to Room 441 uses the corrected junctions under every routing policy', { skip }, () => {
  const pkg = loadPackage();
  const { routeIndoors } = loadIndoor('indoor-routing');
  const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
  const route = (mode, allowUnverified) => routeIndoors(pkg, { origin: roomEndpoint(pkg, '235'), destination: roomEndpoint(pkg, '441'),
    options: { mode, allowUnverified, elevatorWaitSeconds: 30 } });
  for (const mode of ['shortest-time', 'avoid-stairs']) {
    const result = route(mode, true);
    assert.equal(result.status, 'route', mode);
    const floor2 = result.legs.filter((leg) => leg.kind === 'floor' && leg.floorId === 'floor-2')
      .flatMap((leg) => leg.traversals).reduce((sum, step) => sum + step.horizontalMeters, 0);
    assert.ok(floor2 < 23, `${mode}: Floor 2 walk ${floor2.toFixed(1)} m (59.7 m before the corrections)`);
    assert.ok(result.totalSeconds < 90, `${mode}: ${result.totalSeconds.toFixed(0)} s (117 s before)`);
    assert.deepEqual(result.legs.filter((leg) => leg.kind === 'transition').map((leg) => leg.connectorId), ['E2']);
    const steps = generateIndoorInstructions(result, pkg.floors);
    assert.ok(!steps.some((step) => step.direction === 'Turn around'), `${mode}: no backtrack remains`);
    assert.equal(steps.at(-1).completedTraversals, result.legs.flatMap((leg) => leg.traversals).length);
    // Unknown access and accessibility are preserved, so the stricter policies still refuse the route.
    assert.equal(route(mode, false).status, 'no-permitted-route', `${mode} without unverified permission`);
  }
  assert.equal(route('confirmed-accessible', true).status, 'no-confirmed-accessible-route');
  assert.ok(pkg.mapping.unresolved.some((entry) => entry.floor === 'floor-2' && /dotted/i.test(entry.reason)),
    'the unverified dotted partition on the old detour stays documented');
});

test('Floor 5: rooms in the 544 and 546 open areas connect directly, and Room 540 is reached through Room 542 both ways', { skip }, () => {
  const pkg = loadPackage();
  const { routeIndoors } = loadIndoor('indoor-routing');
  const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
  const route = (from, to, options = {}) => routeIndoors(pkg, { origin: roomEndpoint(pkg, from), destination: roomEndpoint(pkg, to),
    options: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30, ...options } });
  const door = (number) => pkg.rooms.find((entry) => entry.number === number).doors[0];
  // Before the shared paths: 26.7 m, 29.9 m, 23.7 m, 22.9 m; every one of these left through the area doorway.
  for (const [from, to, limit, entry] of [['547', '548', 6, '546'], ['548', '547', 6, '546'], ['542', '544A', 4, '544'],
    ['544A', '544C', 10, '544'], ['552', '547', 13, '546'], ['540', '542', 30, '544'], ['542', '540', 30, '544'],
    ['540', '544A', 30, '544'], ['544A', '540', 30, '544']]) {
    const result = route(from, to);
    assert.equal(result.status, 'route', `${from} -> ${to}`);
    assert.ok(result.horizontalMeters < limit, `${from} -> ${to}: ${result.horizontalMeters.toFixed(1)} m`);
    const visited = result.legs.flatMap((leg) => leg.traversals).map((step) => step.to.id);
    assert.ok(!visited.includes(door(entry)), `${from} -> ${to} stays inside the area`);
    const steps = generateIndoorInstructions(result, pkg.floors);
    assert.ok(!steps.some((step) => step.direction === 'Turn around'), `${from} -> ${to}: no turnaround`);
    assert.equal(steps.at(-1).completedTraversals, result.legs.flatMap((leg) => leg.traversals).length);
  }
  // Room 540 is still reached through Room 542 from inside the 544 area (it also has its own opening since revision 5).
  for (const [from, to] of [['540', '544B'], ['544B', '540']]) {
    const nested = route(from, to);
    assert.equal(nested.status, 'route', `${from} -> ${to}`);
    assert.ok(nested.legs.flatMap((leg) => leg.traversals).some((step) => step.to.id === door('542') || step.from.id === door('542')),
      `${from} -> ${to} passes through Room 542`);
  }
  // Unknown permissions stay unknown: without unverified connections nothing in the areas is routable.
  for (const mode of ['shortest-time', 'avoid-stairs']) assert.equal(route('547', '548', { mode, allowUnverified: false }).status, 'no-permitted-route');
  assert.equal(route('547', '548', { mode: 'confirmed-accessible' }).status, 'no-confirmed-accessible-route');
});

test('Floor 5: routes between rooms outside the open areas never use their destination-only paths', { skip }, () => {
  const pkg = loadPackage();
  const { routeIndoors } = loadIndoor('indoor-routing');
  const areaRooms = new Set(pkg.edges.filter((edge) => edge.destinationRooms && edge.from.startsWith('floor-5'))
    .flatMap((edge) => edge.destinationRooms));
  const outside = pkg.rooms.filter((entry) => entry.floor === 'floor-5' && entry.doors.length && !areaRooms.has(entry.id));
  assert.ok(outside.length >= 8);
  for (const a of outside) for (const b of outside) {
    if (a === b) continue;
    const result = routeIndoors(pkg, { origin: { kind: 'room', buildingId: pkg.buildingId, roomId: a.id },
      destination: { kind: 'room', buildingId: pkg.buildingId, roomId: b.id },
      options: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 } });
    if (result.status !== 'route') continue;
    assert.ok(!result.legs.flatMap((leg) => leg.traversals).some((step) => step.edge.destinationRooms),
      `${a.number} -> ${b.number} cuts through a destination-only area`);
  }
});

// ---- Synthetic shared areas (no private data) ----------------------------------------------------------------------
// A 200 x 120 px plan at 0.05 m per pixel with one main hallway. Room A0's doorway enters an open area whose shared
// paths serve rooms A1, A2 and A3; room N1 is reached through room A1. Rooms B and C open onto the main hallway.
const syntheticModules = loadIndoor('plan-alignment');
function syntheticArea({ walls = [], change, rooms = [] } = {}) {
  const frame = { lat0: 42.27, lng0: -71.8 };
  const at = (x, y) => syntheticModules.fromLocal(frame, { x: x * 0.05, y: -y * 0.05 });
  const pkg = {
    schemaVersion: 1, buildingId: 'synthetic-area', revision: 'synthetic-0', name: 'Synthetic Area', outdoorBuildingName: 'Synthetic Area',
    floors: [{ id: 'floor-1', ordinal: 1, label: 'Floor 1', plan: { asset: 'synthetic/floor-1', widthPx: 200, heightPx: 120,
      calibration: { status: 'preliminary', referencePoints: [[0, 0], [200, 0], [0, 120], [200, 120]].map(([x, y], i) =>
        ({ id: `p${i}`, px: [x, y], ...at(x, y), source: 'derived', accuracyMeters: 1 })) } } }],
    nodes: [], edges: [], rooms, entrances: [],
  };
  const floor = {
    floor: 'floor-1', register: [1, 0, 0, 0], spines: { main: [[10, 100], [100, 100], [190, 100]] },
    rooms: `
B 20 112 20 108 main
C 180 112 180 108 main
A0 100 85 100 90 main
A1 40 15
A2 80 15
A3 150 15
N1 8 15
`,
    areas: { A0: { entry: 'A0', spines: { trunk: [[100, 90], [100, 40], [40, 40]], east: [[100, 40], [150, 40]] },
      rooms: { A1: { threshold: [40, 25] }, A2: { threshold: [80, 25] }, A3: { threshold: [150, 25] } } } },
    interior: [['N1', { from: 'A1', via: [[20, 25]], threshold: [8, 25] }]],
    stops: [],
  };
  const definition = { building: 'synthetic-area', revision: 'synthetic-1', connectors: {}, floors: [floor] };
  change?.(floor);
  const image = { width: 200, height: 120, rgba: (x, y) => walls.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)
    ? [0, 0, 0, 255] : [255, 255, 255, 255] };
  return generate(pkg, definition, '/synthetic', { loadImage: () => image });
}
const idOf = (pkg, number) => pkg.rooms.find((entry) => entry.number === number).id;
const syntheticRoute = (pkg, from, to, options = {}) => loadIndoor('indoor-routing').routeIndoors(pkg, {
  origin: { kind: 'room', buildingId: pkg.buildingId, roomId: idOf(pkg, from) },
  destination: { kind: 'room', buildingId: pkg.buildingId, roomId: idOf(pkg, to) },
  options: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30, ...options } });
const visits = (route) => route.legs.flatMap((leg) => leg.traversals).flatMap((step) => [step.from.id, step.to.id]);

test('regeneration preserves package room names and unmapped rooms without a separate catalog', () => {
  const rooms = [
    { id: 'floor-1-room-b', number: 'B', name: 'Named Room', floor: 'floor-1', doors: [] },
    { id: 'floor-1-room-z', number: 'Z', name: 'Unmapped Room', floor: 'floor-1', doors: [],
      unmappedReason: 'No distinct doorway identified.' },
  ];
  const { result } = syntheticArea({ rooms });
  assert.equal(result.rooms.find((room) => room.number === 'B').name, 'Named Room');
  assert.deepEqual(result.rooms.find((room) => room.number === 'Z'), rooms[1]);
  assert.ok(result.rooms.every((room) => !('nameEvidence' in room) && !('geometryEvidence' in room)));
});

test('shared area paths are single destination-only edges serving every room reached through the area', () => {
  const { result, report } = syntheticArea();
  assert.equal(report.failedSegments.length, 0);
  const id = (number) => idOf(result, number);
  const keys = result.edges.map((edge) => [edge.from, edge.to].sort().join('|'));
  assert.equal(new Set(keys).size, keys.length, 'no duplicate node pairs');
  const areaPaths = result.edges.filter((edge) => edge.destinationRooms?.includes(id('A1')) && edge.destinationRooms.includes(id('A3')));
  assert.ok(areaPaths.length >= 4, 'trunk and branch segments are shared');
  for (const edge of areaPaths) assert.deepEqual([...edge.destinationRooms].sort(), ['A1', 'A2', 'A3', 'N1'].map(id).sort());
  const approach = (number) => result.edges.filter((edge) => edge.from === result.rooms.find((r) => r.number === number).doors[0] ||
    edge.to === result.rooms.find((r) => r.number === number).doors[0]);
  assert.deepEqual(approach('A2').map((edge) => edge.destinationRooms), [[id('A2')]], 'a room approach serves only its room');
  assert.ok(approach('A1').some((edge) => edge.destinationRooms.includes(id('N1'))), 'the approach to A1 also serves N1');
  assert.ok(result.edges.filter((edge) => edge.destinationRooms).every((edge) => edge.access === 'unknown' && edge.accessibility === 'unknown'));
  assert.ok(result.nodes.filter((node) => node.kind === 'hallway').every((node) => node.access === 'unknown'));
});

test('rooms in a shared area route directly to each other, and nested rooms work in both directions', () => {
  const { result } = syntheticArea();
  const entry = result.rooms.find((room) => room.number === 'A0').doors[0];
  const a1a3 = syntheticRoute(result, 'A1', 'A3');
  assert.equal(a1a3.status, 'route');
  assert.ok(!visits(a1a3).includes(entry), 'stays inside the area');
  // 140 px at 0.05 m/px through the area; leaving through A0 and returning would add 5 m.
  assert.ok(Math.abs(a1a3.horizontalMeters - 7) < 0.01, `${a1a3.horizontalMeters} m`);
  for (const [from, to] of [['N1', 'A3'], ['A3', 'N1'], ['N1', 'B'], ['B', 'N1']]) {
    const route = syntheticRoute(result, from, to);
    assert.equal(route.status, 'route', `${from} -> ${to}`);
    assert.ok(visits(route).includes(result.rooms.find((room) => room.number === 'A1').doors[0]), `${from} -> ${to} passes A1`);
  }
  assert.equal(syntheticRoute(result, 'A1', 'A3', { allowUnverified: false }).status, 'no-permitted-route',
    'unknown access still needs unverified connections');
});

test('a restricted room blocks only itself, and a restricted area entrance cannot be bypassed', () => {
  const restrict = (pkg, nodeId) => {
    pkg.nodes.find((node) => node.id === nodeId).access = 'restricted';
    for (const edge of pkg.edges) if (edge.from === nodeId || edge.to === nodeId) edge.access = 'restricted';
    return pkg;
  };
  const { result } = syntheticArea();
  const doorOf = (pkg, number) => pkg.rooms.find((room) => room.number === number).doors[0];
  const roomRestricted = restrict(structuredClone(result), doorOf(result, 'A2'));
  assert.equal(syntheticRoute(roomRestricted, 'B', 'A2').status, 'no-permitted-route');
  for (const [from, to] of [['A1', 'A3'], ['B', 'A3'], ['N1', 'A3']]) {
    const route = syntheticRoute(roomRestricted, from, to);
    assert.equal(route.status, 'route', `${from} -> ${to} still works`);
    assert.ok(!visits(route).includes(doorOf(result, 'A2')), `${from} -> ${to} avoids the restricted room`);
  }
  const entryRestricted = restrict(structuredClone(result), doorOf(result, 'A0'));
  for (const target of ['A1', 'A2', 'A3', 'N1']) {
    assert.equal(syntheticRoute(entryRestricted, 'B', target).status, 'no-permitted-route', `B -> ${target}`);
  }
  assert.equal(syntheticRoute(entryRestricted, 'A1', 'A3').status, 'route', 'rooms inside still reach each other');
  assert.equal(syntheticRoute(entryRestricted, 'B', 'C').status, 'route', 'unrelated circulation is unaffected');
});

test('overlapping room scopes merge on a shared segment; general and destination-only use of one segment is rejected', () => {
  // Two nested rooms behind A1 share their first leg; the shared edge serves both.
  const { result } = syntheticArea({ change: (floor) => {
    floor.rooms += 'N2 8 35\n';
    floor.interior.push(['N2', { from: 'A1', via: [[20, 25]], threshold: [8, 35] }]);
  } });
  const id = (number) => idOf(result, number);
  const shared = result.edges.filter((edge) => edge.destinationRooms?.includes(id('N1')) && edge.destinationRooms.includes(id('N2'))
    && !edge.destinationRooms.includes(id('A1')));
  assert.equal(shared.length, 1);
  // A destination-only chain along an unsplit general hallway segment is a mapping error, not a silent merge.
  assert.throws(() => syntheticArea({ change: (floor) => {
    floor.spines.side = [[150, 70], [190, 70]];
    floor.rooms += 'D 195 60\n';
    floor.interior.push(['D', { from: 'B', via: [[150, 70], [190, 70]], threshold: [195, 62] }]);
  } }), /requested both as general circulation and as a destination-only link/);
});

test('an area path that crosses a wall is withheld and reported, never forced through', () => {
  // The wall crosses the trunk between x = 60 and 64 (y = 30 to 50).
  const { report, debug } = syntheticArea({ walls: [[60, 30, 64, 50]] });
  assert.ok(report.failedSegments.some((segment) => segment.reason.includes('ink')));
  assert.ok(report.unresolved.some((entry) => entry.kind === 'area'));
  const crossing = debug[0].edges.filter(({ points: [a, b] }) => Math.min(a[0], b[0]) < 60 && Math.max(a[0], b[0]) > 64 &&
    Math.min(a[1], b[1]) <= 50 && Math.max(a[1], b[1]) >= 30);
  assert.deepEqual(crossing, [], 'no accepted edge passes through the wall');
});

// ---- Synthetic multiple openings (no private data) -----------------------------------------------------------------
// Hallways "main" (y = 100) and "south" (y = 20); optionally linked the long way round at x = 190. Room L has its
// regular doorway on main plus openings on south and main. Room M is reached through L and also has an opening on south.
function syntheticOpenings({ link = false } = {}) {
  const frame = { lat0: 42.27, lng0: -71.8 };
  const at = (x, y) => syntheticModules.fromLocal(frame, { x: x * 0.05, y: -y * 0.05 });
  const pkg = {
    schemaVersion: 1, buildingId: 'synthetic-openings', revision: 'synthetic-0', name: 'Synthetic Openings', outdoorBuildingName: 'Synthetic Openings',
    floors: [{ id: 'floor-1', ordinal: 1, label: 'Floor 1', plan: { asset: 'synthetic/floor-1', widthPx: 200, heightPx: 120,
      calibration: { status: 'preliminary', referencePoints: [[0, 0], [200, 0], [0, 120], [200, 120]].map(([x, y], i) =>
        ({ id: `p${i}`, px: [x, y], ...at(x, y), source: 'derived', accuracyMeters: 1 })) } } }],
    nodes: [], edges: [], rooms: [], entrances: [],
  };
  const floor = {
    floor: 'floor-1', register: [1, 0, 0, 0],
    spines: { main: [[10, 100], [190, 100]], south: [[10, 20], [190, 20]], ...(link ? { link: [[190, 100], [190, 20]] } : {}) },
    rooms: `
B 20 112 20 108 main
S 20 8 20 12 south
L 100 60 100 92 main
M 40 60
`,
    interior: [['M', { from: 'L', via: [[60, 60]], threshold: [40, 60] }]],
    openings: { L: [{ at: [100, 28], spine: 'south' }, { at: [150, 92], spine: 'main' }], M: [{ at: [40, 28], spine: 'south' }] },
    stops: [],
  };
  const definition = { building: 'synthetic-openings', revision: 'synthetic-1', connectors: {}, floors: [floor] };
  const image = { width: 200, height: 120, rgba: () => [255, 255, 255, 255] };
  return generate(pkg, definition, '/synthetic', { loadImage: () => image }).result;
}

test('openings add doorways with stable IDs, each linked once to a hallway, alongside existing and reached-through doorways', () => {
  const pkg = syntheticOpenings();
  const doors = (number) => pkg.rooms.find((room) => room.number === number).doors;
  assert.deepEqual(doors('L'), ['floor-1-door-l', 'floor-1-door-l-opening-1', 'floor-1-door-l-opening-2']);
  assert.deepEqual(doors('M'), ['floor-1-door-m', 'floor-1-door-m-opening-1']);
  for (const id of ['floor-1-door-l-opening-1', 'floor-1-door-l-opening-2', 'floor-1-door-m-opening-1']) {
    const links = pkg.edges.filter((edge) => edge.from === id || edge.to === id);
    assert.equal(links.length, 1, `${id} has one link`);
    assert.equal(links[0].kind, 'door');
    assert.equal(links[0].destinationRooms, undefined, 'an opening is an ordinary doorway, not a destination-only link');
    assert.equal(links[0].access, 'unknown');
    assert.equal(links[0].accessibility, 'unknown');
  }
});

test('the router uses whichever permitted opening is best, in both directions', () => {
  const pkg = syntheticOpenings();
  const end = (from, to) => syntheticRoute(pkg, from, to);
  assert.equal(end('S', 'L').destination.node.id, 'floor-1-door-l-opening-1');
  assert.equal(end('L', 'S').origin.node.id, 'floor-1-door-l-opening-1');
  assert.equal(end('B', 'L').destination.node.id, 'floor-1-door-l');
  assert.equal(end('L', 'B').origin.node.id, 'floor-1-door-l');
  assert.equal(end('S', 'M').destination.node.id, 'floor-1-door-m-opening-1');
  assert.equal(end('M', 'B').origin.node.id, 'floor-1-door-m', 'M still leaves through L when that is the only way to B');
  assert.equal(syntheticRoute(pkg, 'S', 'L', { allowUnverified: false }).status, 'no-permitted-route');
  assert.equal(syntheticRoute(pkg, 'S', 'L', { mode: 'confirmed-accessible' }).status, 'no-confirmed-accessible-route');
});

test('restricting one opening leaves the other permitted doorways usable', () => {
  const pkg = syntheticOpenings({ link: true });
  const restrict = (nodeId) => {
    pkg.nodes.find((node) => node.id === nodeId).access = 'restricted';
    for (const edge of pkg.edges) if (edge.from === nodeId || edge.to === nodeId) edge.access = 'restricted';
  };
  restrict('floor-1-door-l-opening-1');
  restrict('floor-1-door-m-opening-1');
  // With the south openings restricted, routes come round by the link and use L's other doorways or M's route through L.
  for (const [from, to, permitted] of [['S', 'L', ['floor-1-door-l', 'floor-1-door-l-opening-2']],
    ['L', 'S', ['floor-1-door-l', 'floor-1-door-l-opening-2']], ['S', 'M', ['floor-1-door-m']]]) {
    const route = syntheticRoute(pkg, from, to);
    assert.equal(route.status, 'route', `${from} -> ${to}`);
    assert.ok(permitted.includes(from === 'L' ? route.origin.node.id : route.destination.node.id), `${from} -> ${to}`);
    assert.ok(!visits(route).some((id) => /opening-1$/.test(id)), `${from} -> ${to} avoids the restricted openings`);
  }
});

test('a room with several openings is never a path between hallways for unrelated routes', () => {
  const unlinked = syntheticOpenings();
  assert.equal(syntheticRoute(unlinked, 'B', 'S').status, 'disconnected', 'only the room joins the two hallways');
  const linked = syntheticOpenings({ link: true });
  const route = syntheticRoute(linked, 'B', 'S');
  assert.equal(route.status, 'route');
  assert.ok(!visits(route).some((id) => /door-(l|m)/.test(id)), 'the route keeps to the hallways');
  assert.ok(route.horizontalMeters > 15, 'it takes the long way round');
});

test('Floors 2-5: lobbies 240, 340, 440 and 540 use their plan openings beside Stair A and keep their other doorways', { skip }, () => {
  const pkg = loadPackage();
  const { routeIndoors } = loadIndoor('indoor-routing');
  const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
  const route = (from, to, options = {}) => routeIndoors(pkg, { origin: roomEndpoint(pkg, from), destination: roomEndpoint(pkg, to),
    options: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30, ...options } });
  const room = (number) => pkg.rooms.find((entry) => entry.number === number);
  for (const number of ['240', '340', '440', '540']) {
    const doors = room(number).doors;
    assert.equal(doors.length, 2, number);
    assert.match(doors[1], /-opening-1$/);
    const links = pkg.edges.filter((edge) => edge.from === doors[1] || edge.to === doors[1]);
    assert.equal(links.length, 1);
    assert.ok(links.every((edge) => !edge.destinationRooms && edge.access === 'unknown' && edge.accessibility === 'unknown'));
    assert.ok(pkg.mapping.unresolved.some((entry) => entry.reference === `${number} south-east opening`), `${number} needs field verification`);
  }
  // Before: 118.1 m (Stair B) and 52.5, 50.7, 39.7 m to the neighbouring rooms.
  for (const [from, to, limit] of [['440', '540', 10], ['540', '440', 10], ['440', '441', 13], ['340', '341', 16], ['240', '241', 16], ['500', '540', 17]]) {
    const result = route(from, to);
    assert.equal(result.status, 'route', `${from} -> ${to}`);
    assert.ok(result.horizontalMeters < limit, `${from} -> ${to}: ${result.horizontalMeters.toFixed(1)} m`);
    const steps = generateIndoorInstructions(result, pkg.floors);
    assert.ok(!steps.some((step) => step.direction === 'Turn around'));
    assert.equal(steps.at(-1).completedTraversals, result.legs.flatMap((leg) => leg.traversals).length);
  }
  assert.deepEqual(route('440', '540').legs.filter((leg) => leg.kind === 'transition').map((leg) => leg.connectorId), ['A']);
  const avoid = route('440', '540', { mode: 'avoid-stairs' });
  assert.equal(avoid.status, 'route');
  assert.ok(avoid.legs.every((leg) => leg.kind !== 'transition' || leg.connectorKind === 'elevator'));
  // Reached-through doorways stay: 540 through 542 and 240 through 250.
  for (const [from, to, door] of [['542', '540', 'floor-5-door-540'], ['540', '542', 'floor-5-door-540'], ['250', '240', 'floor-2-door-240']]) {
    const result = route(from, to);
    assert.equal(from === '540' ? result.origin.node.id : result.destination.node.id, door, `${from} -> ${to}`);
  }
  assert.equal(route('440', '540', { allowUnverified: false }).status, 'no-permitted-route');
  assert.equal(route('440', '540', { mode: 'confirmed-accessible' }).status, 'no-confirmed-accessible-route');
});
