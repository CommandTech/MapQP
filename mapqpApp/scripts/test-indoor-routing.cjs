const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const { routeIndoors, INDOOR_WALK_METERS_PER_SECOND, DEFAULT_ELEVATOR_WAIT_SECONDS } = loadIndoor('indoor-routing');
const { fromLocal, distanceMeters } = loadIndoor('plan-alignment');
const { floorRouteFeatures } = loadIndoor('review-layers');
const { initialRouteTesterState, updateRouteTester, routeTesterRequest } = loadIndoor('route-tester-state');
const buildingId = 'route-fixture';
const field = { source: 'field-verified', reference: 'Synthetic field evidence' };
const options = (override = {}) => ({ mode: 'shortest-time', allowUnverified: false, elevatorWaitSeconds: 30, ...override });

function node(id, floor, x, y = 0, kind = 'hallway', connectorId) {
  return { id, floor: String(floor), kind, access: 'public', evidence: { access: field, accessibility: field },
    ...(connectorId ? { connector: { id: connectorId }, name: connectorId } : {}),
    ...fromLocal({ lat0: 42, lng0: -71 }, { x, y }) };
}
function edge(from, to, changes = {}) {
  return { from, to, kind: 'walk', access: 'public', accessibility: 'accessible',
    evidence: { access: field, accessibility: field }, ...changes };
}
function vertical(from, to, kind, seconds, timing = 'estimated') {
  return edge(from, to, { kind, seconds, timing: { basis: timing, reference: 'Synthetic connector timing' },
    accessibility: kind === 'stairs' ? 'inaccessible' : 'accessible' });
}
function fixture(nodes, edges, roomDoors = { start: ['start'], finish: ['finish'] }, entrances = []) {
  return {
    schemaVersion: 1, buildingId, name: 'Route Fixture', revision: 'fixture-1', outdoorBuildingName: 'Route Fixture',
    mapping: { status: 'field-verified', unresolved: [] },
    floors: [...new Set(nodes.map(({ floor }) => floor))].map((id) => ({ id, ordinal: Number(id), label: id })),
    nodes, edges, entrances,
    rooms: Object.entries(roomDoors).map(([id, doors]) =>
      ({ id, name: id, number: id, floor: nodes.find((entry) => entry.id === doors[0])?.floor ?? nodes[0].floor, doors })),
  };
}
const room = (roomId, id = buildingId) => ({ kind: 'room', buildingId: id, roomId });
const entrance = (entranceIds, id = buildingId) => ({ kind: 'entrance', buildingId: id, entranceIds });
const steps = (route) => route.legs.flatMap((leg) => leg.traversals);
const request = (origin = room('start'), destination = room('finish'), override) =>
  ({ origin, destination, options: options(override) });
const run = (pkg, override, origin, destination) => routeIndoors(pkg, request(origin, destination, override));
const approx = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.0001, `${actual} ~= ${expected}`);

test('a temporary edge origin prorates the original directed edge and snaps close endpoints without zero-length traversals', () => {
  const p=fixture([node('start',1,0,0,'door'),node('a',1,1),node('b',1,11),node('finish',1,13,0,'door')],
    [edge('start','a'),edge('a','b',{oneWay:true}),edge('b','finish')]);
  const origin={kind:'edge',buildingId,revision:p.revision,floorId:'1',edgeIndex:1,offsetMeters:3};
  for(const mode of ['shortest-time','avoid-stairs','confirmed-accessible']){
    const result=run(p,{mode},origin);
    assert.equal(result.status,'route');
    const first=steps(result)[0];
    assert.equal(first.edge,p.edges[1]);
    assert.equal(first.reversed,false);
    approx(first.horizontalMeters,7);
    approx(first.travelSeconds,7/INDOOR_WALK_METERS_PER_SECOND);
    assert.equal(first.partial.fromMeters,3);
    approx(first.partial.toMeters,10);
    assert.equal(p.nodes.length,4);
  }
  assert.equal(run(p,{},origin,room('start')).status,'disconnected');
  const length=distanceMeters(p.nodes[1],p.nodes[2]);
  assert.equal(run(p,{}, {...origin,offsetMeters:.01}).origin.node.id,'a');
  const end=run(p,{}, {...origin,offsetMeters:length-.01});
  assert.equal(end.origin.node.id,'b');
  assert.equal(steps(end).length,1);
  for(const invalid of [{revision:'old'},{floorId:'2'},{edgeIndex:99},{offsetMeters:-1},{offsetMeters:length+1}]){
    assert.equal(run(p,{}, {...origin,...invalid}).status,'invalid-endpoint');
  }
});

test('restarting from a remembered corridor can turn around but still respects one-way edges', () => {
  const { rememberIndoorOrigin, getRecentIndoorOrigin, clearRecentIndoorOrigin } = loadIndoor('recent-indoor-origin');
  const p=fixture([node('start',1,0,0,'door'),node('a',1,1),node('b',1,11),node('finish',1,13,0,'door')],
    [edge('start','a'),edge('a','b'),edge('b','finish')]);
  const previous={kind:'edge',buildingId,revision:p.revision,floorId:'1',edgeIndex:1,offsetMeters:3,direction:'forward'};
  try {
    rememberIndoorOrigin(previous, fromLocal({lat0:42,lng0:-71},{x:4,y:0}), 1000);
    const restarted=getRecentIndoorOrigin(p, undefined, '1', 2000);
    assert.ok(restarted);
    assert.equal(restarted.direction, undefined);
    const back=run(p,{},restarted,room('start'));
    assert.equal(back.status,'route');
    assert.equal(steps(back)[0].reversed,true);
    p.edges[1].oneWay=true;
    assert.equal(run(p,{},restarted,room('start')).status,'disconnected');
    assert.equal(run(p,{},restarted,room('finish')).status,'route');
  } finally {
    clearRecentIndoorOrigin();
  }
});

test('edge origins enforce both original endpoint permissions and destination room scope', () => {
  const p=fixture([node('start',1,0,0,'door'),node('a',1,1),node('b',1,11),node('finish',1,13,0,'door')],
    [edge('start','a'),edge('a','b'),edge('b','finish')]);
  const source={kind:'edge',buildingId,revision:p.revision,floorId:'1',edgeIndex:1,offsetMeters:3};
  p.nodes[1].access='restricted';
  assert.equal(run(p,{allowUnverified:true},source).status,'no-permitted-route');
  assert.equal(run(p,{allowUnverified:true},{...source,offsetMeters:.01}).status,'no-permitted-route');
  p.nodes[1].access='public';
  p.edges[1].destinationRooms=['finish'];
  p.edges[2].destinationRooms=['finish'];
  assert.equal(run(p,{},source,room('start')).status,'disconnected');
  assert.equal(run(p,{},source).status,'route');
});

function verifyRoute(pkg, route) {
  assert.equal(route.status, 'route', JSON.stringify(route));
  assert.equal(route.buildingId, pkg.buildingId);
  assert.equal(route.revision, pkg.revision);
  const traversals = steps(route);
  assert.equal(traversals[0].from.id, route.origin.node.id);
  assert.equal(traversals.at(-1).to.id, route.destination.node.id);
  for (const [position, step] of traversals.entries()) {
    const stored = pkg.edges[step.edgeIndex];
    assert.equal(step.edge, stored);
    assert.equal(step.from.id, step.reversed ? stored.to : stored.from);
    assert.equal(step.to.id, step.reversed ? stored.from : stored.to);
    if (step.reversed) assert.ok(!stored.oneWay);
    if (position) assert.equal(traversals[position - 1].to.id, step.from.id);
    const permitted = [stored.access, step.from.access, step.to.access];
    assert.ok(permitted.every((access) => access !== 'restricted'));
    if (!route.options.allowUnverified) assert.ok(permitted.every((access) => access === 'public'));
    if (route.options.mode !== 'shortest-time') {
      assert.notEqual(stored.kind, 'stairs');
      assert.notEqual(stored.accessibility, 'inaccessible');
    }
    if (stored.destinationRooms) assert.ok(stored.destinationRooms.some((roomId) =>
      [route.origin.requested.roomId, route.destination.requested.roomId].includes(roomId)));
    if (step.from.floor !== step.to.floor) {
      assert.equal(step.horizontalMeters, 0);
      assert.equal(step.travelSeconds, stored.seconds);
    } else {
      approx(step.horizontalMeters, distanceMeters(step.from, step.to));
      approx(step.travelSeconds, step.horizontalMeters / INDOOR_WALK_METERS_PER_SECOND);
    }
  }
  for (const leg of route.legs) {
    if (leg.kind === 'floor') {
      assert.ok(leg.traversals.every((step) => step.from.floor === leg.floorId && step.to.floor === leg.floorId));
    } else {
      assert.equal(leg.fromFloorId, leg.traversals[0].from.floor);
      assert.equal(leg.toFloorId, leg.traversals.at(-1).to.floor);
      assert.ok(leg.traversals.every((step) => step.edge.kind === leg.connectorKind));
    }
  }
  approx(route.horizontalMeters, traversals.reduce((sum, step) => sum + step.horizontalMeters, 0));
  approx(route.totalSeconds, traversals.reduce((sum, step) => sum + step.travelSeconds + step.boardingSeconds, 0));
  approx(route.totalSeconds, route.horizontalSeconds + route.connectorSeconds + route.elevatorWaitSeconds);
  return route;
}

function sameFloor() {
  return fixture([
    node('start', 1, 0, 0, 'door'), node('finish', 1, 10, 0, 'door'),
    node('middle', 1, 4), node('detour', 1, 5, 15),
  ], [edge('start', 'detour'), edge('detour', 'finish'), edge('start', 'middle'), edge('middle', 'finish')]);
}

test('same-floor routing follows the shortest mapped walk and reports exact edge identity', () => {
  const pkg = sameFloor();
  const route = verifyRoute(pkg, run(pkg));
  assert.deepEqual(steps(route).map((step) => step.edgeIndex), [2, 3]);
  assert.equal(route.legs.length, 1);
  approx(route.horizontalMeters, 10);
  approx(route.totalSeconds, 10 / INDOOR_WALK_METERS_PER_SECOND);
});

test('route display joins all graph vertices in one line on a contiguous floor leg', () => {
  const pkg = sameFloor();
  const route = verifyRoute(pkg, run(pkg));
  const features = floorRouteFeatures(route, '1');
  const lines = features.filter(({ type }) => type === 'line');
  assert.deepEqual(lines, [{
    type: 'line',
    edgeIndexes: [2, 3],
    points: ['start', 'middle', 'finish'].map((id) => {
      const { lat, lng } = pkg.nodes.find((entry) => entry.id === id);
      return { lat, lng };
    }),
  }]);
  assert.deepEqual(features.filter(({ type }) => type === 'point').map(({ routeMarker }) => routeMarker), ['destination']);
  assert.deepEqual(floorRouteFeatures(route, '2'), []);
});

test('route display keeps separate visits to one floor and filters connector markers by floor', () => {
  const pkg = fixture([
    node('start', 1, 0, 0, 'door'), node('finish', 1, 6, 0, 'door'),
    node('a1', 1, 1, 0, 'elevator', 'A'), node('a2', 2, 1, 0, 'elevator', 'A'),
    node('b2', 2, 5, 0, 'elevator', 'B'), node('b1', 1, 5, 0, 'elevator', 'B'),
  ], [
    edge('start', 'a1'), vertical('a1', 'a2', 'elevator', 8), edge('a2', 'b2'),
    vertical('b2', 'b1', 'elevator', 8), edge('b1', 'finish'),
  ]);
  const route = verifyRoute(pkg, run(pkg));
  const first = floorRouteFeatures(route, '1');
  const second = floorRouteFeatures(route, '2');
  const point = (id) => {
    const { lat, lng } = pkg.nodes.find((entry) => entry.id === id);
    return { lat, lng };
  };
  assert.deepEqual(first.filter(({ type }) => type === 'line').map(({ points }) => points),
    [[point('start'), point('a1')], [point('b1'), point('finish')]]);
  assert.deepEqual(second.filter(({ type }) => type === 'line').map(({ points }) => points), [[point('a2'), point('b2')]]);
  assert.deepEqual(first.filter(({ type }) => type === 'point').map(({ routeMarker, point }) => [routeMarker, point]),
    [['destination', point('finish')], ['connector', point('a1')], ['connector', point('b1')]]);
  assert.deepEqual(second.filter(({ type }) => type === 'point').map(({ routeMarker, point }) => [routeMarker, point]),
    [['connector', point('a2')], ['connector', point('b2')]]);
});

test('one-way and parallel edges preserve the usable instance and direction', () => {
  const pkg = sameFloor();
  pkg.edges = [
    edge('start', 'finish', { oneWay: true, access: 'restricted' }),
    edge('start', 'finish', { oneWay: true }),
  ];
  assert.equal(steps(verifyRoute(pkg, run(pkg)))[0].edgeIndex, 1);
  assert.equal(run(pkg, {}, room('finish'), room('start')).status, 'disconnected');
});

test('equal costs are deterministic and multiple doorway candidates use the shortest eligible pair', () => {
  const pkg = sameFloor();
  pkg.nodes.push(node('start-second', 1, 3, 0, 'door'), node('finish-second', 1, 5, 0, 'door'));
  pkg.rooms[0].doors.push('start-second');
  pkg.rooms[1].doors.push('finish-second');
  pkg.edges.push(edge('start-second', 'middle'), edge('middle', 'finish-second'), edge('middle', 'finish-second'));
  const routes = Array.from({ length: 8 }, () => verifyRoute(pkg, run(pkg)));
  assert.deepEqual(routes.map((route) => steps(route).map((step) => step.edgeIndex)), Array(8).fill([4, 5]));
  assert.equal(routes[0].origin.node.id, 'start-second');
  assert.equal(routes[0].destination.node.id, 'finish-second');
});

test('entrance routing selects the best supplied candidate and supports travel in reverse', () => {
  const pkg = sameFloor();
  pkg.nodes.push(node('west', 1, 2, 0, 'entrance'), node('east', 1, 9, 0, 'entrance'));
  pkg.entrances = [
    { id: 'west', node: 'west', outdoorEntranceName: 'West', alignment: 'verified', accessibility: 'accessible' },
    { id: 'east', node: 'east', outdoorEntranceName: 'East', alignment: 'verified', accessibility: 'accessible' },
  ];
  pkg.edges.push(edge('west', 'middle'), edge('east', 'finish'));
  const candidates = entrance(['west', 'east']);
  const forward = verifyRoute(pkg, run(pkg, {}, candidates, room('finish')));
  const reverse = verifyRoute(pkg, run(pkg, {}, room('finish'), candidates));
  assert.equal(forward.origin.entrance.id, 'east');
  assert.equal(reverse.destination.entrance.id, 'east');
  assert.equal(steps(reverse)[0].reversed, true);
  pkg.entrances[1].alignment = 'preliminary';
  assert.equal(run(pkg, {}, entrance(['east']), room('finish')).status, 'no-permitted-route');
  assert.ok(verifyRoute(pkg, run(pkg, { allowUnverified: true }, entrance(['east']), room('finish'))).warnings.includes('preliminary-entrance'));
});

function crossFloor() {
  return fixture([
    node('start', 1, 0, 0, 'door'), node('finish', 2, 0, 0, 'door'),
    node('lift1', 1, 1, 0, 'elevator', 'A'), node('lift2', 2, 1, 0, 'elevator', 'A'),
    node('stairs1', 1, 2, 0, 'stairs', 'East'), node('stairs2', 2, 2, 0, 'stairs', 'East'),
  ], [
    edge('start', 'lift1'), vertical('lift1', 'lift2', 'elevator', 8, 'measured'), edge('lift2', 'finish'),
    edge('start', 'stairs1'), vertical('stairs1', 'stairs2', 'stairs', 12), edge('stairs2', 'finish'),
  ]);
}

test('elevator wait influences the route cost and stairs stay excluded under stricter modes', () => {
  const pkg = crossFloor();
  const fast = verifyRoute(pkg, run(pkg));
  assert.equal(fast.legs[1].connectorKind, 'stairs');
  assert.ok(fast.warnings.includes('known-inaccessible-connection'));
  const noWait = verifyRoute(pkg, run(pkg, { elevatorWaitSeconds: 0 }));
  assert.equal(noWait.legs[1].connectorKind, 'elevator');
  const stairFree = verifyRoute(pkg, run(pkg, { mode: 'avoid-stairs' }));
  assert.equal(stairFree.legs[1].connectorKind, 'elevator');
  assert.equal(stairFree.legs[1].traversals[0].timingBasis, 'measured');
  assert.equal(stairFree.connectorSeconds, 8);
  assert.equal(stairFree.elevatorWaitSeconds, 30);
  const confirmed = verifyRoute(pkg, run(pkg, { mode: 'confirmed-accessible' }));
  assert.equal(confirmed.preliminary, false);
  assert.equal(confirmed.legs[1].connectorKind, 'elevator');
});

test('unknown access requires preview and known restricted edges and nodes remain excluded', () => {
  const pkg = sameFloor();
  pkg.edges = [edge('start', 'finish', { access: 'unknown' })];
  assert.equal(run(pkg).status, 'no-permitted-route');
  const preview = verifyRoute(pkg, run(pkg, { allowUnverified: true }));
  assert.equal(preview.preliminary, true);
  assert.ok(preview.warnings.includes('unknown-access'));
  pkg.edges[0].access = 'restricted';
  assert.equal(run(pkg, { allowUnverified: true }).status, 'no-permitted-route');
  pkg.edges[0].access = 'public';
  pkg.nodes.find((entry) => entry.id === 'finish').access = 'restricted';
  assert.equal(run(pkg, { allowUnverified: true }).status, 'no-permitted-route');
});

test('unknown physical accessibility and step-free landings do not establish wheelchair access', () => {
  const pkg = crossFloor();
  pkg.edges[1].accessibility = 'unknown';
  for (const stop of pkg.nodes.filter((entry) => entry.kind === 'elevator')) {
    stop.connector.stepFreeLanding = true;
    stop.evidence.accessibility = { source: 'user-confirmed', reference: 'Step-free landing only' };
  }
  assert.equal(run(pkg, { mode: 'avoid-stairs' }).status, 'no-stair-free-route');
  assert.equal(run(pkg, { mode: 'confirmed-accessible', allowUnverified: true }).status, 'no-confirmed-accessible-route');
  const preview = verifyRoute(pkg, run(pkg, { mode: 'avoid-stairs', allowUnverified: true }));
  assert.ok(preview.warnings.includes('unknown-accessibility'));
  assert.ok(preview.preliminary);
  assert.equal(preview.legs[1].connectorKind, 'elevator');
});

function elevatorChoices() {
  return fixture([
    node('start', 1, 0, 0, 'door'), node('finish', 3, 0, 0, 'door'),
    node('a1', 1, 1, 0, 'elevator', 'A'), node('a2', 2, 1, 0, 'elevator', 'A'),
    node('b2', 2, 3, 0, 'elevator', 'B'), node('b3', 3, 3, 0, 'elevator', 'B'),
    node('c1', 1, 10, 0, 'elevator', 'C'), node('c2', 2, 10, 0, 'elevator', 'C'),
    node('c3', 3, 10, 0, 'elevator', 'C'),
  ], [
    edge('start', 'a1'), vertical('a1', 'a2', 'elevator', 3), edge('a2', 'b2'),
    vertical('b2', 'b3', 'elevator', 3), edge('b3', 'finish'),
    edge('start', 'c1'), vertical('c1', 'c2', 'elevator', 6), vertical('c2', 'c3', 'elevator', 6), edge('c3', 'finish'),
  ]);
}

test('a boarding allowance can favor one continuous ride over faster links requiring a transfer', () => {
  const pkg = elevatorChoices();
  const noWait = verifyRoute(pkg, run(pkg, { elevatorWaitSeconds: 0 }));
  assert.deepEqual(noWait.legs.filter((leg) => leg.kind === 'transition').map((leg) => leg.connectorId), ['A', 'B']);
  const waited = verifyRoute(pkg, run(pkg, { elevatorWaitSeconds: 45 }));
  const [ride] = waited.legs.filter((leg) => leg.kind === 'transition');
  assert.equal(ride.connectorId, 'C');
  assert.deepEqual(ride.traversals.map((step) => step.boardingSeconds), [45, 0]);
  assert.equal(waited.connectorSeconds, 12);
  assert.equal(waited.elevatorWaitSeconds, 45);
  assert.equal(waited.legs.length, 3);
  assert.deepEqual(floorRouteFeatures(waited, '2').map((feature) => feature.label), ['Continue in C']);
  assert.ok(floorRouteFeatures(waited, '1').some((feature) => feature.type === 'line'));
  assert.ok(floorRouteFeatures(waited, '3').some((feature) => feature.type === 'line'));
});

test('a route that requires changing elevators pays one allowance for each boarding', () => {
  const pkg = elevatorChoices();
  pkg.edges = pkg.edges.slice(0, 5);
  const result = verifyRoute(pkg, run(pkg, { elevatorWaitSeconds: 21 }));
  assert.deepEqual(steps(result).map((step) => step.boardingSeconds), [0, 21, 0, 21, 0]);
  assert.equal(result.elevatorWaitSeconds, 42);
  assert.equal(result.connectorSeconds, 6);
});

test('a cheaper arrival at an intermediate landing does not displace an already-boarded state', () => {
  const pkg = fixture([
    node('start', 1, 0, 0, 'door'), node('finish', 3, 0, 0, 'door'),
    node('a1', 1, 1, 0, 'elevator', 'A'), node('a2', 2, 1, 0, 'elevator', 'A'),
    node('a3', 3, 1, 0, 'elevator', 'A'), node('s1', 1, 2, 0, 'stairs', 'S'),
    node('s2', 2, 2, 0, 'stairs', 'S'),
  ], [
    edge('start', 'a1'), vertical('a1', 'a2', 'elevator', 4), vertical('a2', 'a3', 'elevator', 4), edge('a3', 'finish'),
    edge('start', 's1'), vertical('s1', 's2', 'stairs', 5), edge('s2', 'a2'),
  ]);
  const result = verifyRoute(pkg, run(pkg, { elevatorWaitSeconds: 45 }));
  assert.deepEqual(steps(result).map((step) => step.edgeIndex), [0, 1, 2, 3]);
  assert.equal(result.elevatorWaitSeconds, 45);
});

test('room-scoped links allow departure and arrival but cannot become through circulation', () => {
  const pkg = sameFloor();
  pkg.nodes.push(node('local', 1, 7, 0, 'door'));
  pkg.rooms.push({ id: 'local', number: 'local', name: 'Local', floor: '1', doors: ['local'] });
  pkg.edges = [
    edge('start', 'middle'), edge('middle', 'local', { destinationRooms: ['local'] }),
    edge('local', 'finish'),
  ];
  assert.equal(run(pkg).status, 'disconnected');
  assert.equal(verifyRoute(pkg, run(pkg, {}, room('start'), room('local'))).destination.node.id, 'local');
  assert.equal(verifyRoute(pkg, run(pkg, {}, room('local'), room('start'))).origin.node.id, 'local');
  pkg.edges[1].destinationRooms = ['finish'];
  assert.equal(run(pkg).status, 'disconnected', 'a destination scope may not exit into regular circulation');
});

test('a shared multi-room area serves its rooms and their departures but is never a shortcut for unrelated routes', () => {
  // Hallway h1 - h2 is 100 m. A shared area path h1 - a - h2 (about 12 m) serves rooms x and y only.
  const nodes = [node('start', 1, 0, -2, 'door'), node('h1', 1, 0, 0), node('h2', 1, 100, 0), node('finish', 1, 100, -2, 'door'),
    node('a', 1, 50, 5), node('x', 1, 48, 7, 'door'), node('y', 1, 52, 7, 'door')];
  const area = { destinationRooms: ['x', 'y'] };
  const edges = [edge('start', 'h1', { kind: 'door' }), edge('h1', 'h2'), edge('h2', 'finish', { kind: 'door' }),
    edge('h1', 'a', area), edge('a', 'h2', area), edge('a', 'x', { kind: 'door', destinationRooms: ['x'] }),
    edge('a', 'y', { kind: 'door', destinationRooms: ['y'] })];
  const pkg = fixture(nodes, edges, { start: ['start'], finish: ['finish'], x: ['x'], y: ['y'] });
  const through = run(pkg);
  assert.ok(through.horizontalMeters > 100, 'start -> finish keeps to the hallway');
  assert.ok(!steps(through).some((step) => step.edge.destinationRooms), 'no area link on an unrelated route');
  const xy = verifyRoute(pkg, run(pkg, {}, room('x'), room('y')));
  assert.deepEqual(steps(xy).map((step) => step.to.id), ['a', 'y'], 'x -> y stays inside the area');
  assert.ok(verifyRoute(pkg, run(pkg, {}, room('x'), room('finish'))).horizontalMeters < 60, 'x can leave by the nearer side');
  pkg.edges.splice(1, 1);
  assert.equal(run(pkg).status, 'disconnected', 'without the hallway the area does not connect unrelated rooms');
});

test('invalid references, missing packages, empty endpoints, and identical endpoints have distinct outcomes', () => {
  const pkg = sameFloor();
  assert.equal(routeIndoors(undefined, request()).status, 'missing-package');
  assert.equal(run(pkg, {}, room('start', 'wrong')).status, 'invalid-endpoint');
  assert.equal(run(pkg, {}, entrance([])).status, 'invalid-endpoint');
  assert.equal(run(pkg, {}, room('start'), room('start')).status, 'already-there');
  assert.equal(run(pkg, { elevatorWaitSeconds: Infinity }).status, 'invalid-options');
  pkg.rooms[1].doors = [];
  assert.deepEqual(run(pkg), { status: 'unmapped-room', endpoint: 'destination' });
  pkg.edges[0].to = 'missing';
  assert.equal(run(pkg).status, 'invalid-graph');
});

test('changing either endpoint, swapping, preferences, and clearing always invalidate tester results', () => {
  const pkg = sameFloor();
  const origin = room('start');
  const destination = room('finish');
  const initial = initialRouteTesterState(true);
  assert.equal(initial.preview, false);
  assert.equal(initial.mode, 'avoid-stairs');
  assert.equal(Number(initial.elevatorWait), DEFAULT_ELEVATOR_WAIT_SECONDS);
  assert.equal(routeTesterRequest(initial), undefined);
  const state = { ...initial, origin, destination, preview: true, result: run(pkg) };
  for (const action of [
    { type: 'clear' }, { type: 'swap' }, { type: 'preview', enabled: false }, { type: 'mode', mode: 'confirmed-accessible' },
    { type: 'wait', seconds: '55' }, { type: 'endpoint', which: 'origin', endpoint: destination },
    { type: 'endpoint', which: 'destination', endpoint: origin },
  ]) assert.equal(updateRouteTester(state, action).result, undefined, action.type);
  assert.deepEqual(updateRouteTester(state, { type: 'swap' }).origin, destination);
  assert.deepEqual(updateRouteTester(state, { type: 'swap' }).destination, origin);
  const strict = updateRouteTester(state, { type: 'mode', mode: 'confirmed-accessible' });
  assert.equal(updateRouteTester(strict, { type: 'preview', enabled: true }).preview, false);
  assert.equal(routeTesterRequest(updateRouteTester(state, { type: 'wait', seconds: '25,5' })).options.elevatorWaitSeconds, 25.5);
  assert.ok(Number.isNaN(routeTesterRequest({ ...state, elevatorWait: '' }).options.elevatorWaitSeconds));
});

const privatePackage = path.join(__dirname, '../src/data/unity-hall.json');
test('Unity Hall can recover from a confirmed unexpected landing without offering unidentified hallway midpoints',
  {skip:!fs.existsSync(privatePackage)}, () => {
    const pkg=require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(privatePackage,'utf8')));
    const {correctionLocations}=loadIndoor('indoor-correction');
    const locations=correctionLocations(pkg,id=>pkg.floors.find(floor=>floor.id===id).label);
    assert.ok(locations.every(entry=>entry.endpoint.kind!=='edge'));
    const landing=locations.find(entry=>entry.node.kind==='elevator'&&entry.node.floor==='floor-4');
    const target=pkg.rooms.find(candidate=>candidate.number==='235');
    const result=routeIndoors(pkg,{origin:landing.endpoint,destination:room(target.id,pkg.buildingId),
      options:options({mode:'avoid-stairs',allowUnverified:true,elevatorWaitSeconds:41})},
    require('../src/data/wpi-buildings.json'));
    assert.equal(result.status,'route');
    assert.equal(result.origin.node.id,landing.node.id);
    assert.equal(result.destination.requested.roomId,target.id);
    assert.equal(result.options.elevatorWaitSeconds,41);
    assert.ok(steps(result).every(traversal=>traversal.edge.kind!=='stairs'));
  });
test('private Unity Hall routes cover all five floors, keep stair C unresolved, and respect scoped access', {
  skip: !fs.existsSync(privatePackage),
}, () => {
  const pkg = require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(privatePackage, 'utf8')));
  const outdoor = require('../src/data/wpi-buildings.json');
  const byRoom = (number) => room(pkg.rooms.find((entry) => entry.number === number).id, pkg.buildingId);
  const byEntrance = (pattern) => entrance([pkg.entrances.find((entry) => pattern.test(entry.outdoorEntranceName)).id], pkg.buildingId);
  const byMode = (a, b, mode = 'avoid-stairs', preview = true) =>
    routeIndoors(pkg, request(a, b, { mode, allowUnverified: preview }), outdoor);
  const same = verifyRoute(pkg, byMode(byRoom('100'), byRoom('150')));
  assert.deepEqual(same.legs.map((leg) => leg.kind), ['floor']);
  const across = verifyRoute(pkg, byMode(byRoom('100'), byRoom('520')));
  const transfers = across.legs.filter((leg) => leg.kind === 'transition');
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].traversals.length, 4);
  assert.ok(['E1', 'E2'].includes(transfers[0].connectorId));
  assert.equal(across.elevatorWaitSeconds, DEFAULT_ELEVATOR_WAIT_SECONDS);
  assert.equal(across.connectorSeconds, 32);
  const stops = transfers[0].traversals.flatMap(({ from, to }) => [from, to]);
  assert.equal(new Set(stops.map(({ floor }) => floor)).size, 5);
  assert.ok(stops.every((stop) => stop.connector.stepFreeLanding));
  assert.ok(across.preliminary);
  assert.ok(across.warnings.includes('unknown-accessibility'));
  assert.equal(byMode(byRoom('100'), byRoom('520'), 'confirmed-accessible').status, 'no-confirmed-accessible-route');
  assert.equal(byMode(byRoom('100'), byRoom('150'), 'shortest-time', false).status, 'no-permitted-route');
  const north = byEntrance(/Boyton/i);
  verifyRoute(pkg, byMode(north, byRoom('141')));
  verifyRoute(pkg, byMode(byRoom('141'), north));
  assert.equal(byMode(north, byRoom('100')).status, 'disconnected');
  assert.equal(byMode(byRoom('367'), byRoom('320')).status, 'unmapped-room');
  for (const entry of pkg.entrances) {
    const start = entrance([entry.id], pkg.buildingId);
    verifyRoute(pkg, byMode(start, byRoom(/Boyton/i.test(entry.outdoorEntranceName) ? '141' : '235')));
  }
  assert.ok(pkg.mapping.unresolved.some((entry) => entry.reference === 'Stair C'));
  assert.ok(!pkg.edges.some(({ from, to }) => [from, to].some((id) =>
    pkg.nodes.find((entry) => entry.id === id)?.connector?.id === 'C')));
});

test('route tester controls select endpoints, calculate, swap, and clear the displayed result', () => {
  const ts = require('typescript');
  const vm = require('node:vm');
  const file = path.join(__dirname, '../src/components/indoor-route-tester.tsx');
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  let index = 0;
  const stateSlots = [];
  const jsx = (type, props) => ({ type, props });
  const exports = {};
  vm.runInNewContext(code, { exports, require(name) {
    if (name === 'react') return {
      useMemo: (factory) => factory(),
      useState(initial) {
        const key = index++;
        if (!(key in stateSlots)) stateSlots[key] = initial;
        return [stateSlots[key], (next) => { stateSlots[key] = next; }];
      },
    };
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
    if (name === 'react-native') return {
      StyleSheet: { create: (styles) => styles }, Platform: { OS: 'ios' }, Keyboard: { dismiss() {} },
      Pressable: 'button', Text: 'text', TextInput: 'input', Switch: 'switch', View: 'view',
    };
    if (name.endsWith('/use-accessibility-preferences')) return { useAccessibilityPreferences: () => ({}) };
    return loadIndoor(name.split('/').at(-1));
  } });
  let state = initialRouteTesterState(false);
  const pkg = sameFloor();
  let tree;
  const render = () => {
    index = 0;
    tree = exports.default({
      pkg, outdoorBuildings: [{ name: pkg.outdoorBuildingName, entrances: [] }], state,
      dispatch(action) { state = updateRouteTester(state, action); },
      colors: { background: '#fff', text: '#111', outline: '#777' }, fontSize: 1, onSelectFloor() {},
    });
  };
  const all = (root, predicate) => Array.isArray(root) ? root.flatMap((child) => all(child, predicate)) :
    root && typeof root === 'object' ? [...(predicate(root) ? [root] : []), ...all(root.props.children, predicate)] : [];
  const caption = (root) => typeof root === 'string' ? root :
    Array.isArray(root) ? root.map(caption).join('') : captionChildren(root);
  const captionChildren = (root) => root?.props ? caption(root.props.children) : '';
  const press = (label) => {
    const button = all(tree, (entry) => entry.type === 'button' && caption(entry).startsWith(label))[0];
    assert.ok(button && !button.props.disabled, label);
    button.props.onPress();
    render();
  };
  const input = (label, value) => {
    const field = all(tree, ({ props }) => props.accessibilityLabel === label)[0];
    field.props.onChangeText(value);
    render();
  };
  const choose = (which, query) => {
    press(which);
    input('Find a room or entrance', query);
    press(`Room ${query}`);
  };
  render();
  press('Test indoor route');
  choose('Start:', 'start');
  choose('Destination:', 'finish');
  press('Calculate route');
  assert.equal(state.result.status, 'route');
  assert.ok(caption(tree).includes('To Room finish'));
  press('Swap start and destination');
  assert.equal(state.result, undefined);
  assert.equal(state.origin.roomId, 'finish');
  press('Calculate route');
  assert.equal(state.result.origin.node.id, 'finish');
  press('Avoid stairs');
  assert.equal(state.result, undefined);
  press('Calculate route');
  input('Estimated elevator wait per boarding in seconds', '45');
  assert.equal(state.result, undefined);
  press('Calculate route');
  press('Clear route');
  assert.equal(state.result, undefined);
  assert.ok(!caption(tree).includes('Route found'));
  assert.equal(state.origin.roomId, 'finish');
  assert.equal(state.destination.roomId, 'start');
});
