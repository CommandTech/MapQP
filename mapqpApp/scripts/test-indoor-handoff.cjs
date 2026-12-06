const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { syntheticBuilding } = require('./fixtures/synthetic-building.cjs');

const { prepareHandoff } = loadIndoor('combined-journey');
const { prepareIndoorHandoff } = loadIndoor('indoor-handoff');
const { routeIndoors } = loadIndoor('indoor-routing');
const { initialIndoorProgress, updateIndoorProgress } = loadIndoor('indoor-progress');
const { getPlanAlignment } = loadIndoor('plan-alignment');
const { stablePressure } = loadIndoor('pressure-floor-reference');
const { initialFloorState, updateFloorDetection } = loadIndoor('indoor-floor-detection');

test('validated entrance handoff supplies an anchor and the starting floor for the map and directions', () => {
  const { pkg, outdoor } = syntheticBuilding();
  const destination = { kind: 'room', buildingId: pkg.buildingId, roomId: '201', floorId: '2', doorwayIds: ['f2-door-201'] };
  const journey = { id: 1, phase: 'outdoor', destination, entrance: { id: 'west', name: 'West Entrance' },
    policy: { indoor: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 } } };
  const handoff = prepareHandoff(journey, pkg, (building, request) => routeIndoors(building, request, outdoor));
  assert.equal(handoff.status, 'ready');
  const prepared = prepareIndoorHandoff({ ...journey, indoorRoute: handoff.route }, pkg, destination.roomId);
  assert.equal(prepared.knownFloor, '1');
  assert.equal(prepared.floor, '1');
  assert.ok(getPlanAlignment(pkg.floors.find(floor => floor.id === prepared.floor).plan, false));
  const state = updateIndoorProgress(initialIndoorProgress(destination),
    { type: 'route', route: prepared.route, instructions: prepared.instructions });
  assert.equal(state.journey.viewedFloor, '1');
  assert.ok(state.journey.instructions.length > 0);
  assert.equal(prepareIndoorHandoff({ ...journey, indoorRoute: handoff.route }, pkg, 'other-room'), undefined);
  assert.equal(prepareIndoorHandoff({ ...journey, entrance: { id: 'east' }, indoorRoute: handoff.route }, pkg, '201').knownFloor, undefined);
});

test('the floor of the entrance used anchors subsequent barometer estimates', () => {
  const { pkg, outdoor } = syntheticBuilding();
  // Give the fixture a second-floor entrance to verify the actual entrance floor is used in both directions.
  const upper = pkg.nodes.find(node => node.id === 'f2-hall-s');
  upper.kind = 'entrance';
  outdoor[0].entrances.push({ name: 'Upper Entrance', latitude: upper.lat, longitude: upper.lng, floor: 2, accessibility: true });
  pkg.entrances.push({ id: 'upper', outdoorEntranceName: 'Upper Entrance', node: 'f2-hall-s',
    accessibility: 'accessible', alignment: 'preliminary' });
  const profile = { buildingId: pkg.buildingId, mappingRevision: pkg.revision, profileRevision: 'test-pressure',
    floors: [{ floorId: '1', relativePressureHpa: 0 }, { floorId: '2', relativePressureHpa: .52 }] };
  const entrancePressure = stablePressure(Array.from({ length: 8 }, (_, i) => ({ at: i * 1000, pressure: 978 })), 7000);
  assert.equal(entrancePressure, 978);
  for (const [entrance, from, to, room, door] of [
    ['west', '1', '2', '201', 'f2-door-201'],
    ['upper', '2', '1', '101', 'f1-door-101'],
  ]) {
    const destination = { kind: 'room', buildingId: pkg.buildingId, roomId: room, floorId: to, doorwayIds: [door] };
    const journey = { id: 1, phase: 'outdoor', destination, entrance: { id: entrance, name: entrance },
      policy: { indoor: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 } } };
    const handoff = prepareHandoff(journey, pkg, (building, request) => routeIndoors(building, request, outdoor));
    assert.equal(handoff.status, 'ready', `${entrance}: ${JSON.stringify(handoff.failure)}`);
    const prepared = prepareIndoorHandoff({ ...journey, indoorRoute: handoff.route }, pkg, room);
    assert.equal(prepared.knownFloor, from);
    let state = updateFloorDetection(profile, initialFloorState(), {
      type: 'anchor', floorId: prepared.knownFloor, pressure: entrancePressure, at: 7000,
    });
    const floorDelta = profile.floors.find(floor => floor.floorId === to).relativePressureHpa -
      profile.floors.find(floor => floor.floorId === from).relativePressureHpa;
    // Begin travelling immediately, before there is time to sample a second baseline after mounting guidance.
    for (let elapsed = 250; elapsed <= 22000; elapsed += 250) {
      const at = 7000 + elapsed;
      state = updateFloorDetection(profile, state, { type: 'pressure', at, sensorAt: at + 44000,
        pressure: entrancePressure * Math.exp(-floorDelta * Math.min(elapsed / 6000, 1) / 1000) });
    }
    assert.equal(state.estimatedFloor, to, `entered at ${entrance}`);
    assert.equal(state.baseline.pressure, entrancePressure);
  }
});
