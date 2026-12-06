const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const recentIndoor = loadIndoor('recent-indoor-origin');

// Exercise the actual journey hook with release-mode globals and controlled navigation dependencies.
function renderJourney(initial, { coordinates = null, origins = [], entranceOrigin = undefined, nearEntrance = false, distance = Infinity,
  nearbyId = distance <= 5 ? 'door' : undefined, planResult,
  pressureFloor, isDev = false,
  rawFix = coordinates && { ...coordinates, accuracy: 3, timestamp: Date.now(), receivedAt: Date.now() } } = {}) {
  let effects = [];
  const events = [];
  const launches = [];
  const refs = [];
  let refIndex = 0;
  let clock = Date.now();
  let current = initial;
  let validatedPackage;
  const pkg = { buildingId: 'unity', revision: 'r1', name: 'Unity Hall', outdoorBuildingName: 'Unity Hall', entrances: [],
    floors: [{ id: '1' }, { id: '2' }], nodes: [], edges: [] };
  const react = {
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: value }),
    useState: () => [rawFix, () => {}],
    useSyncExternalStore: (_subscribe, get) => get(),
    useEffect: (effect) => effects.push(effect),
  };
  const store = {
    get: () => current,
    subscribe: () => () => {},
    dispatch: (event) => {
      events.push(event);
      if (event.type === 'start') current = { ...current, ...event, phase: 'planning', id: 1 };
      if (event.type === 'handoff') current = { ...current, phase: 'handoff', indoorRoute: event.indoorRoute };
      if (event.type === 'switch-entrance') current = { ...current, entrance: { id: event.choice.entrance.id }, indoorRoute: event.choice.indoorRoute };
      if (event.type === 'cancel') current = { ...current, phase: 'idle' };
      return current;
    },
  };
  const dependencies = {
    react,
    'react-native': { AccessibilityInfo: { announceForAccessibility() {} },
      AppState: { addEventListener: () => ({ remove() {} }) } },
    '../context/settings-context': { useSettings: () => ({ deviceAccessibility: {
      screenReaderEnabled: false, detectionStatus: { screenReaderEnabled: 'available' },
    } }) },
    '../indoor/combined-journey': {
      journeyStore: store, journeyActive: (value) => value.phase !== 'idle', samePolicy: () => true,
      prepareHandoff: (_journey, data) => { validatedPackage = data; return { status: 'ready', route: { revision: '1' } }; },
    },
    '../indoor/indoor-start-location': { indoorStartCandidates: () => origins, nearbyEntranceOrigin: () => entranceOrigin,
      nearbyEntranceId: (_pkg, fix) => fix.accuracy <= 20 && Date.now() - fix.timestamp <= 15000 ? nearbyId : undefined,
      possiblyNearEntrance: () => nearEntrance },
    '../indoor/recent-indoor-origin': recentIndoor,
    '../indoor/indoor-floor-detection': { pressureProfileForPackage: () => undefined },
    '../indoor/entrance-selection': { indoorOptionsFor: () => ({}), planCombinedJourney: async (input) => {
      events.push({ type: 'plan-entrance', input });
      return typeof planResult === 'function' ? planResult(input) : planResult ?? { status: 'failed' };
    } },
    '../indoor/indoor-routing': { DEFAULT_ELEVATOR_WAIT_SECONDS: 30, routeIndoors() {} },
    '../indoor/private-data': { loadPrivateIndoorData: () => ({ packages: [pkg] }), outdoorBuildings: [] },
    '../utils/map-logic': { getDistanceFromLatLonInMeters: () => distance },
    '../utils/routing': {},
    './use-entrance-detection': { useEntranceDetection: () => ({ proximity: { proximity: 'unknown', poorAccuracy: false } }) },
    '../indoor/automation-session': { recordAutomation() {} },
    '../indoor/raw-location': { ...loadIndoor('raw-location'), subscribeRawFixes: () => () => {} },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-combined-journey.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  const exports = {};
  class ClockDate extends Date { static now() { return clock; } }
  vm.runInNewContext(outputText, { exports, __DEV__: isDev, setTimeout() {}, Date: ClockDate,
    require(name) { if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`); return dependencies[name]; } });
  const navigation = { coordinates, activeTargetKey: null, handleDestinationChange() {},
    handleCancelRoute: () => events.push({ type: 'cancel-route' }), navigationSpeech: { cancel() {}, request() {} } };
  const render = () => {
    refIndex = 0;
    effects = [];
    const controller = exports.useCombinedJourney(navigation, [{ id: 'unity', name: 'Unity Hall', entrances: [] }], true,
      (...args) => launches.push(args), () => pressureFloor);
    effects.forEach((effect) => effect());
    return controller;
  };
  const controller = render();
  return { controller, events, launches, pkg, render, setClock: value => { clock = value; },
    setRawFix: value => { rawFix = value; }, getValidatedPackage: () => validatedPackage };
}

const room = { destination: { buildingId: 'unity', roomId: '141', floorId: '1', doorwayIds: ['door'] },
  room: { number: '141' }, buildingName: 'Unity Hall', floorLabel: 'Floor 1', mapping: 'mapped' };

test('release builds offer mapped rooms and start the combined journey', () => {
  const { controller, events } = renderJourney({ id: 0, phase: 'idle' });
  assert.equal(controller.roomsAvailable, true);
  assert.equal(controller.startRoom(room), true);
  assert.equal(events.find((event) => event.type === 'start').destination.roomId, '141');
  assert.equal(controller.startRoom({ ...room, mapping: 'unmapped' }), false);
});

test('release builds start from an indoor location when already inside', () => {
  const { controller, launches } = renderJourney({ id: 0, phase: 'idle' }, {
    coordinates: { latitude: 42, longitude: -71 }, origins: [{ nodeId: 'hallway' }],
  });
  assert.equal(controller.startRoom(room), true);
  assert.equal(launches[0][0].roomId, '141');
  assert.equal(launches[0][1][0].nodeId, 'hallway');
});

test('cancel and restart uses the recent indoor position instead of routing back to an entrance', () => {
  const origin = { kind: 'edge', buildingId: 'unity', revision: 'r1', floorId: '2', edgeIndex: 0, offsetMeters: 5,
    direction: 'forward', uncertaintyMeters: 3 };
  try {
    for (const isDev of [false, true]) {
      const fixture = renderJourney({ id: 0, phase: 'idle' }, {
        coordinates: { latitude: 42, longitude: -71 }, origins: [{ floorId: '1' }, { floorId: '2' }],
        entranceOrigin: { kind: 'node', floorId: '1', nodeId: 'entrance' }, isDev,
      });
      // The tracker records an estimated corridor position immediately before guidance closes.
      recentIndoor.rememberIndoorOrigin(origin, { lat: 42, lng: -71 });
      fixture.controller.cancel();
      assert.equal(fixture.controller.startRoom(room), true);
      assert.equal(fixture.launches.length, 1);
      assert.equal(fixture.launches[0][0].roomId, '141');
      assert.equal(fixture.launches[0][1][0].floorId, '2');
      assert.equal(fixture.launches[0][1][0].edgeIndex, 0);
      assert.equal(fixture.launches[0][1][0].offsetMeters, 5);
      assert.equal(fixture.launches[0][1][0].direction, undefined);
      assert.equal(fixture.events.some(event => event.type === 'start'), false);
      recentIndoor.clearRecentIndoorOrigin();
    }
  } finally {
    recentIndoor.clearRecentIndoorOrigin();
  }
});

test('an ambiguous indoor tracker can restart from a GPS projection using known building and floor context', () => {
  const fixture = renderJourney({ id: 0, phase: 'idle' }, {
    coordinates: { latitude: 42, longitude: -71 }, nearEntrance: true, pressureFloor: '2',
    origins: [{ kind: 'edge', floorId: '1', edgeIndex: 1 }, { kind: 'edge', floorId: '2', edgeIndex: 2 }],
  });
  try {
    recentIndoor.rememberIndoorOrigin({ kind: 'node', buildingId: 'unity', revision: 'r1', floorId: '2', nodeId: 'hall' },
      { lat: 42, lng: -71 });
    // Movement became ambiguous; the building remains known even though the last tracked point cannot be trusted.
    recentIndoor.forgetRecentIndoorPosition();
    fixture.controller.cancel();
    assert.equal(fixture.controller.startRoom(room), true);
    assert.equal(fixture.launches.length, 1);
    assert.equal(fixture.launches[0][1].length, 1);
    assert.equal(fixture.launches[0][1][0].floorId, '2');
    assert.equal(fixture.launches[0][1][0].edgeIndex, 2);
    assert.equal(fixture.events.some(event => event.type === 'start'), false);
  } finally {
    recentIndoor.clearRecentIndoorOrigin();
  }
});

test('a known indoor location with no corridor on the pressure floor never guesses another floor or entrance', () => {
  const fixture = renderJourney({ id: 0, phase: 'idle' }, {
    coordinates: { latitude: 42, longitude: -71 }, nearEntrance: true, pressureFloor: '2',
    origins: [{ kind: 'edge', floorId: '1', edgeIndex: 1 }],
    entranceOrigin: { kind: 'node', floorId: '1', nodeId: 'entrance' },
  });
  try {
    recentIndoor.rememberIndoorOrigin({ kind: 'node', buildingId: 'unity', revision: 'r1', floorId: '2', nodeId: 'hall' },
      { lat: 42, lng: -71 });
    recentIndoor.forgetRecentIndoorPosition();
    assert.equal(fixture.controller.startRoom(room), true);
    assert.equal(fixture.launches.length, 1);
    assert.equal(fixture.launches[0][1], undefined);
    assert.equal(fixture.events.some(event => event.type === 'start'), false);
  } finally {
    recentIndoor.clearRecentIndoorOrigin();
  }
});

test('a mapped nearby entrance takes precedence over ambiguous indoor floor candidates', () => {
  const { controller, launches } = renderJourney({ id: 0, phase: 'idle' }, {
    coordinates: { latitude: 42, longitude: -71 }, origins: [{ floorId: '1' }, { floorId: '2' }],
    entranceOrigin: { kind: 'node', nodeId: 'entrance', floorId: '1' },
  });
  assert.equal(controller.startRoom(room), true);
  assert.equal(launches[0][1].length, 1);
  assert.equal(launches[0][1][0].nodeId, 'entrance');
});
test('an imprecise fix near an entrance plans an outdoor approach instead of prompting for a floor', () => {
  const { controller, events, launches } = renderJourney({ id: 0, phase: 'idle' }, {
    coordinates: { latitude: 42, longitude: -71 }, origins: [{ floorId: '1' }, { floorId: '2' }], nearEntrance: true,
  });
  assert.equal(controller.startRoom(room), true);
  assert.equal(launches.length, 0);
  assert.ok(events.some(event => event.type === 'start'));
});

test('release builds hand off automatically within five meters of the entrance', () => {
  const { events, pkg, getValidatedPackage } = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
    destination: room.destination, entrance: { id: 'door', latitude: 42, longitude: -71 }, policy: {},
  }, { coordinates: { latitude: 42, longitude: -71 }, distance: 3 });
  assert.equal(getValidatedPackage(), pkg);
  assert.ok(events.some((event) => event.type === 'handoff'));
  assert.ok(events.some((event) => event.type === 'cancel-route'));
});
test('a snapped map position alone does not trigger indoor handoff', () => {
  const { events } = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
    destination: room.destination, entrance: { id: 'door', latitude: 42, longitude: -71 }, policy: {},
  }, { coordinates: { latitude: 42, longitude: -71 }, rawFix: null, distance: 3 });
  assert.equal(events.some(event => event.type === 'handoff'), false);
});
test('stale or inaccurate raw positions do not trigger indoor handoff', () => {
  for (const rawFix of [
    { latitude: 42, longitude: -71, accuracy: 4, timestamp: Date.now() - 10000, receivedAt: Date.now() },
    { latitude: 42, longitude: -71, accuracy: 4, timestamp: Date.now() - 30000, receivedAt: Date.now() },
    { latitude: 42, longitude: -71, accuracy: 30, timestamp: Date.now(), receivedAt: Date.now() },
  ]) {
    const { events } = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
      destination: room.destination, entrance: { id: 'door', latitude: 42, longitude: -71 }, policy: {},
    }, { coordinates: { latitude: 42, longitude: -71 }, rawFix, distance: 3 });
    assert.equal(events.some(event => event.type === 'handoff'), false);
  }
});

test('a different mapped doorway is validated before automatic handoff', async () => {
  const choice = { entrance: { id: 'other' }, indoorRoute: { revision: '1' } };
  const { events } = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
    destination: room.destination, entrance: { id: 'door' }, policy: { indoor: {}, outdoor: {} },
  }, { coordinates: { latitude: 42, longitude: -71 }, nearbyId: 'other', planResult: { status: 'ready', choice } });
  await new Promise(resolve => setImmediate(resolve));
  const planned = events.find(event => event.type === 'plan-entrance');
  assert.equal(planned.input.entranceIds[0], 'other');
  assert.deepEqual(events.filter(event => ['switch-entrance', 'handoff'].includes(event.type)).map(event => event.type),
    ['switch-entrance', 'handoff']);
});

test('a doorway with no permitted route or an ambiguous doorway does not start guidance', async () => {
  for (const nearbyId of ['other', undefined]) {
    const { events } = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
      destination: room.destination, entrance: { id: 'door' }, policy: { indoor: {}, outdoor: {} },
    }, { coordinates: { latitude: 42, longitude: -71 }, nearbyId });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.some(event => event.type === 'switch-entrance' || event.type === 'handoff'), false);
  }
});

test('an outdated fix during entrance planning can retry after a fresh reading', async () => {
  let finishPlanning;
  let count = 0;
  const choice = { entrance: { id: 'other' }, indoorRoute: { revision: '1' } };
  const start = Date.now();
  const fixture = renderJourney({ id: 1, owner: 'navigation-screen-1', phase: 'outdoor',
    destination: room.destination, entrance: { id: 'door' }, policy: { indoor: {}, outdoor: {} },
  }, { coordinates: { latitude: 42, longitude: -71 }, nearbyId: 'other', planResult: () => {
    count++;
    return count === 1 ? new Promise(resolve => { finishPlanning = resolve; }) : { status: 'ready', choice };
  } });
  // No concurrent planning while the first request is outstanding.
  fixture.render();
  assert.equal(count, 1);
  fixture.setRawFix(null);
  fixture.render();
  finishPlanning({ status: 'ready', choice });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.events.some(event => event.type === 'handoff'), false);
  const now = start + 6000;
  fixture.setClock(now);
  fixture.setRawFix({ latitude: 42, longitude: -71, accuracy: 3, timestamp: now, receivedAt: now });
  fixture.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 2);
  assert.ok(fixture.events.some(event => event.type === 'handoff'));
});
