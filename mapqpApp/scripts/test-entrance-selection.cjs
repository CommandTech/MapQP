const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const selection = loadIndoor('entrance-selection');
const { routeIndoors } = loadIndoor('indoor-routing');
const unity = loadIndoor('package-format').decodeIndoorPackage(require('../src/data/unity-hall.json'));
const buildings = require('../src/data/wpi-buildings.json');
const entrances = buildings.find(building => building.name === unity.outdoorBuildingName).entrances;
const destination = { kind: 'room', buildingId: unity.buildingId, roomId: 'floor-5-room-520' };

function plan({ avoidStairs = false, outdoorEntrances = entrances, times = {} } = {}) {
  return selection.planCombinedJourney({ pkg: unity, outdoorEntrances, destination,
    policy: { outdoor: { avoidStairs, avoidIndoorRoutes: false, avoidInaccessibleCrosswalks: false },
      indoor: selection.indoorOptionsFor(avoidStairs, 30) },
    routeIndoor: (pkg, request) => routeIndoors(pkg, request, buildings),
    routeOutdoor: async entrance => {
      const seconds = times[entrance.name] ?? 100;
      return seconds < 0 ? null : { seconds, meters: seconds };
    },
    relaxations: () => [],
  });
}

for (const avoidStairs of [false, true]) {
  test(`Unity 520 uses the quickest entrance and continues upstairs (avoid stairs: ${avoidStairs})`, async () => {
    const result = await plan({ avoidStairs, times: { 'Floor 1 Entrance': 10, 'Floor 5 Entrance': 40 } });
    assert.equal(result.status, 'ready');
    assert.equal(result.choice.entrance.outdoorEntranceName, 'Floor 1 Entrance');
    const route = result.choice.indoorRoute;
    assert.equal(route.origin.node.floor, 'floor-1');
    assert.equal(route.destination.node.floor, 'floor-5');
    assert.ok(route.legs.some(leg => leg.kind === 'transition' && ['stairs', 'elevator'].includes(leg.connectorKind)));
    if (avoidStairs) assert.ok(route.legs.every(leg => leg.kind !== 'transition' || leg.connectorKind === 'elevator'));
    assert.equal(result.choice.totalSeconds, 10 + route.totalSeconds);
  });
}

test('disconnected and unreachable entrances do not win even when quicker outdoors', async () => {
  const result = await plan({ times: { 'North Boyton Lot Entrance': 1, 'Floor 1 Entrance': -1,
    'Floor 2 Side Entrance': 20, 'Floor 5 Entrance': 40 } });
  assert.equal(result.status, 'ready');
  assert.equal(result.choice.entrance.outdoorEntranceName, 'Floor 2 Side Entrance');
  assert.ok(result.choice.indoorRoute.legs.some(leg => leg.kind === 'transition' && leg.toFloorId === 'floor-5'));
});

test('avoid stairs skips a quicker entrance that the outdoor data marks inaccessible', async () => {
  const outdoorEntrances = entrances.map(entrance => entrance.name === 'Floor 1 Entrance'
    ? { ...entrance, accessibility: false } : entrance);
  const result = await plan({ avoidStairs: true, outdoorEntrances,
    times: { 'Floor 1 Entrance': 1, 'Floor 2 Side Entrance': 10, 'Floor 5 Entrance': 20 } });
  assert.equal(result.status, 'ready');
  assert.equal(result.choice.entrance.outdoorEntranceName, 'Floor 2 Side Entrance');
  assert.ok(result.choice.indoorRoute.legs.every(leg => leg.kind !== 'transition' || leg.connectorKind === 'elevator'));
});
