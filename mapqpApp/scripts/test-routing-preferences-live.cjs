const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function compile(relative, dependencies, globals = {}) {
  const exports = {};
  const source = fs.readFileSync(path.join(__dirname, '../src', relative), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, console, require(name) {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  }, ...globals });
  return exports;
}
const speechModule = compile('utils/navigation-speech.ts', { 'react-native': { Platform: { OS: 'ios' } } });
const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function engineHarness() {
  const spoken = [];
  let stops = 0;
  const engine = {
    speak(text, options) { spoken.push({ text, options }); },
    async stop() { stops++; },
  };
  return { engine, spoken, get stops() { return stops; } };
}

// Execute the real map hook and formatting/direction-generation code. Inject
// processed GPS state at the speech boundary; filtering and routing are separate.
function navigationHarness({ mode = 'standard', reader = false, routing, indoorRouting, indoorFloorRouting, nearbyIndoorStart, backgroundLoader, alert, saver = false, preferences = {}, remoteData, online = !!remoteData } = {}) {
  const h = engineHarness();
  const slots = [];
  const stateSlots = new Map();
  let cursor = 0;
  let stateCursor = 0;
  let dirty = true;
  let result;
  const positions = [], headings = [], haptics = [], remoteRequests = [];
  let now = 100000;
  const effects = [];
  const intervals = new Map();
  let nextTimer = 1;
  const source = ts.createSourceFile('map-logic.ts', fs.readFileSync(path.join(__dirname, '../src/utils/map-logic.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const hook = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'useMapNavigation');
  const stateNames = hook.body.statements.flatMap((statement) => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.filter((node) => ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useState').map((node) => node.name.elements[0].getText(source)) : []);
  const react = {
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const index = cursor++;
      stateSlots.set(stateNames[stateCursor++], index);
      if (!slots[index]) slots[index] = { value: initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (!slots[index] || deps.some((dep, i) => !Object.is(dep, slots[index].deps[i]))) slots[index] = { value: factory(), deps };
      return slots[index].value;
    },
    useCallback: (callback, deps) => react.useMemo(() => callback, deps),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useEffect(callback, deps) {
      const index = cursor++;
      if (!slots[index] || !deps || deps.some((dep, i) => !Object.is(dep, slots[index].deps[i]))) {
        const previous = slots[index];
        slots[index] = { deps };
        effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = callback(); });
      }
    },
  };
  const geometry = [[0, 0], [0, 0.0009], [0.0009, 0.0009]];
  const plan = {
    geometry, distance: 200, duration: 180,
    navigationPath: geometry.map((coordinate, index) => ({ coordinate, connectionCount: index === 1 ? 3 : 1 })),
  };
  let accessibilityCalls = 0;
  const module = compile('utils/map-logic.ts', {
    react,
    'expo-router': { useFocusEffect: (callback) => react.useEffect(callback, [callback]) },
    '@/context/settings-context': { useSettings: () => ({ batterySaverEnabled: saver, repeatGuidanceEnabled: true, repeatGuidanceSeconds: 9, guidanceDistance: 25, guidanceRate: 1, guidanceVolume: 1, arrivalSpeech: true, arrivalVibration: true, turnVibration: true, rerouteVibration: false, ...preferences, distanceUnits: 'metric', directionStyle: 'natural', navigationMode: mode, deviceAccessibility: { screenReaderEnabled: reader, detectionStatus: { screenReaderEnabled: "available" } } }) },
    // Kept as a trap if a VoiceOver-specific speech branch is reintroduced.
    '@/hooks/use-device-accessibility': { useDeviceAccessibility: () => ({ screenReaderEnabled: reader }) },
    './managed-speech': { managedSpeechEngine: h.engine },
    'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => {} },
    'expo-haptics': { impactAsync: async () => { haptics.push('vibrate'); }, ImpactFeedbackStyle: { Medium: 'Medium' } },
    'expo-location': {
      Accuracy: { BestForNavigation: 1, High: 2, Balanced: 3 }, requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      watchPositionAsync: async (options, callback) => {
        const watch = { options, callback, removed: false, remove() { this.removed = true; } };
        positions.push(watch); return watch;
      }, watchHeadingAsync: async () => {
        const watch = { removed: false, remove() { this.removed = true; } };
        headings.push(watch); return watch;
      },
    },
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Alert: { alert: alert || (() => {}) }, Platform: { OS: 'ios' }, Vibration: { vibrate() {} }, AccessibilityInfo: {
      addEventListener: () => ({ remove() {} }), announceForAccessibility() { accessibilityCalls++; }, announceForAccessibilityWithOptions() { accessibilityCalls++; },
    } },
    './routing': { ...compile('utils/routing.ts', {}), routeBetween: async (...args) => {
      if (routing) await routing(...args);
      return plan;
    } },
    './navigation-speech': speechModule,
    './indoor-routing': { hasIndoorRoomRoutingData: () => !!indoorRouting || !!indoorFloorRouting,
      getNearbyIndoorStart: (...args) => nearbyIndoorStart?.(...args) ?? null, getIndoorRoomRoute: (...args) => {
      if (!indoorRouting) throw new Error('unexpected indoor route');
      return indoorRouting(...args);
    }, getIndoorRoomRouteFromFloor: (...args) => {
      if (!indoorFloorRouting) throw new Error('unexpected indoor-floor route');
      return indoorFloorRouting(...args);
    } },
    './remote-indoor-route': compile('utils/remote-indoor-route.ts', {
      'expo-constants': { __esModule: true, default: { expoConfig: { extra: { SERVER_IP: 'server', PORT: '8000' } } } },
      'expo-secure-store': { getItemAsync: async () => 'token' },
      './server-status': { isServerOnline: () => online },
      './navigation-directions': compile('utils/navigation-directions.ts', {}),
    }, { fetch: async (url) => { remoteRequests.push(url); return { ok: true, json: async () => remoteData }; } }),
    './indoor-floor-download': { isNearIndoorFloor: () => false },
    './server-status': { isServerOnline: () => online, subscribeServerStatus: () => () => {} },
    './navigation-directions': compile('utils/navigation-directions.ts', {}),
    './background-navigation': {
      syncBackgroundNavigation: async () => {},
      stopBackgroundNavigation: async () => {},
      getSavedBackgroundRoute: async () => backgroundLoader ? backgroundLoader() : null,
    },
    '../../modules/navigation-notification': {
      addNavigationExitListener: () => ({ remove() {} }),
      consumeNavigationExit: async () => false,
    },
  }, {
    setInterval(callback, ms) { const id = nextTimer++; intervals.set(id, { callback, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, ms) { const id = nextTimer++; intervals.set(id, { callback, ms }); return id; },
    clearTimeout(id) { intervals.delete(id); }, AbortController,
    Date: class extends Date { static now() { return now; } },
  });
  const buildings = [{ id: 'library', name: 'Library', entrances: [{ name: 'Main', latitude: 0.0009, longitude: 0.0009, accessibility: true, floor: 1 }], ...((indoorRouting || remoteData) ? { indoorBuildingId: 'unity-hall', indoorRoomId: 'floor-4-room-454' } : {}) }];
  function render() {
    let count = 0;
    while (dirty) {
      assert.ok(++count < 30, 'hook renders should settle');
      dirty = false; cursor = 0; stateCursor = 0;
      result = module.useMapNavigation(buildings);
      while (effects.length) effects.shift()();
    }
  }
  async function flush() {
    for (let i = 0; i < 20; i++) { render(); await Promise.resolve(); }
  }
  function inject(name, value) { slots[stateSlots.get(name)].value = value; dirty = true; }
  render();
  return {
    h, module, intervals, flush, positions, headings, haptics, remoteRequests,
    async setSaver(value) { saver = value; dirty = true; await flush(); },
    async setOnline(value) { online = value; dirty = true; await flush(); },
    async setPreferences(changes) { Object.assign(preferences, changes); dirty = true; await flush(); },
    async setForeground(value) { inject("foreground", value); await flush(); },
    get result() { return result; },
    get accessibilityCalls() { return accessibilityCalls; },
    async start(latitude = 0, longitude = 0) {
      inject('coordinates', { latitude, longitude, accuracy: 2, heading: 90 });
      await flush();
      result.handleDestinationChange('library');
      await flush();
    },
    async position(latitude, longitude, index = 0) {
      inject('coordinates', { latitude, longitude, accuracy: 2, heading: 90 });
      inject('currentRouteIndex', index);
      await flush();
    },
    async location(latitude, longitude, elapsed = 1000, accuracy = 2) {
      now += elapsed;
      const watch = positions.filter(item => !item.removed).at(-1);
      assert.ok(watch, 'active location watcher');
      watch.callback({ coords: { latitude, longitude, accuracy, heading: 90, speed: 1 }, timestamp: now });
      await flush();
    },
    async heading(degrees) { inject('currentHeading', degrees); now += 9000; await flush(); },
    async finish() { h.spoken.at(-1).options.onDone(); await flush(); },
  };
}

test('foreground rerouting reacts to two distinct accurate fixes about eight meters away', async () => {
  const calls = [];
  const n = navigationHarness({ routing: async (...args) => calls.push(args) });
  await n.start();
  assert.equal(calls.length, 1);
  await n.location(0.000077, 0.00045);
  assert.equal(calls.length, 1);
  await n.location(0.000077, 0.00045, 0);
  assert.equal(calls.length, 1, 'a repeated fix must not trigger rerouting');
  await n.location(0.000077, 0.00045);
  assert.equal(calls.length, 2);
});

function remoteFloorFixture() {
  return { building_id: 'unity-hall', floor: { id: 'floor-1', label: 'Floor 1', plan: {
    asset: 'unity-hall/floor-1', widthPx: 100, heightPx: 100, placement: {
      topLeft: { lat: .0009, lng: .0009 }, topRight: { lat: .0009, lng: .0019 }, bottomLeft: { lat: .0019, lng: .0009 },
    },
  } }, floor_levels: [{ id: 'floor-1', label: 'Floor 1' }, { id: 'floor-4', label: 'Floor 4' }],
  plan_data_uri: 'data:image/webp;base64,AA==', pressure_profile: { floors: [
    { floorId: 'floor-1', relativePressureHpa: 0 }, { floorId: 'floor-4', relativePressureHpa: 1.5 },
  ] }, route: { room_id: 'floor-4-room-454', destination_floor_id: 'floor-4', geometry: [[.0009, .0009], [.001, .0009]],
    connection_counts: [1, 2], remaining_distance: 20, remaining_duration: 30,
    transition: { kind: 'elevator', floor_id: 'floor-4', floor_label: 'Floor 4' } } };
}

for (const mode of ['standard', 'accessibility']) test(`${mode}: a remote room starts as an entrance route and hands off when a fresh fix reaches it`, async () => {
  const n = navigationHarness({ remoteData: remoteFloorFixture(), mode });
  await n.start();
  assert.equal(n.result.route.pendingIndoor.roomId, 'floor-4-room-454');
  assert.equal(n.result.route.indoor, undefined);
  assert.equal(n.result.routeError, '');
  await n.location(.00072, .0009);
  assert.equal(n.result.route.indoor.remoteFloorId, 'floor-1');
  assert.equal(n.result.route.indoor.floors.length, 1);
  assert.equal(n.result.route.pendingIndoor, undefined);
  assert.equal(n.result.routeError, '');
});

test('a fix at the entrance automatically starts the indoor route', async () => {
  const alerts = [];
  const n = navigationHarness({ remoteData: remoteFloorFixture(), alert: (title) => alerts.push(title) });
  await n.start();
  await n.location(.0009, .0009);
  assert.equal(n.remoteRequests.length, 1);
  assert.equal(n.result.route.indoor.remoteFloorId, 'floor-1');
  assert.equal(alerts.includes('Where are you now?'), false);
});

test('if the user has moved past the entrance while offline, confirm the floor before requesting it', async () => {
  const alerts = [];
  const n = navigationHarness({ remoteData: remoteFloorFixture(), online: false, alert: (title, _message, buttons) => alerts.push({ title, buttons }) });
  await n.start();
  await n.location(.0009, .0009);
  await n.location(.00103, .0009);
  await n.setOnline(true);
  assert.equal(n.remoteRequests.length, 0);
  const prompt = alerts.find(item => item.title === 'Where are you now?');
  assert.ok(prompt);
  prompt.buttons.find(button => button.text === 'At the entrance').onPress();
  await n.flush();
  assert.equal(n.remoteRequests.length, 1);
  assert.equal(n.result.route.indoor.remoteFloorId, 'floor-1');
});

test('indoor arrival waits for both the room position and detected destination floor', async () => {
  const room = [0.001, 0.001];
  const n = navigationHarness({ preferences: { turnVibration: false }, indoorRouting: (_building, _room, _entrance, _avoidStairs, offset) => ({
    geometry: [[0.0009, 0.0009], room],
    navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: room }],
    distance: 20, duration: 10,
    destination: { latitude: room[0], longitude: room[1], label: 'Room 454' },
    indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'entry',
      entryPointIndex: offset - 1, entryFloorId: 'floor-1', destinationFloorId: 'floor-4',
      floorChanges: [{ pointIndex: offset - 1, floorId: 'floor-4' }], directions: [], requiresEntry: false, floors: [] },
  }) });
  await n.start();
  await n.location(room[0], room[1]);
  assert.equal(n.h.spoken.some(item => /^You have arrived/.test(item.text)), false);
  assert.equal(n.haptics.length, 0);
  assert.ok(n.result.route, 'arrival without the destination floor leaves the route active');
  // Move away before the floor is detected: the route may snap to its end,
  // but arrival must use the unsnapped position.
  await n.location(room[0] + 0.00009, room[1], 21000);
  n.result.onIndoorPositionChange(true, 'floor-4');
  await n.flush();
  assert.equal(n.h.spoken.some(item => /^You have arrived/.test(item.text)), false);
  assert.equal(n.haptics.length, 0);
  assert.ok(n.result.route, 'arrival away from the room leaves the route active');
  await n.location(room[0], room[1], 21000);
  assert.equal(n.h.spoken.some(item => /^You have arrived/.test(item.text)), true);
  assert.equal(n.haptics.length, 1);
  assert.equal(n.result.route, null);
  assert.equal(n.result.destinationBuilding, '');
  assert.equal(n.result.routeSteps.length, 0);
});

test('routing preference changes replan the active destination from the latest position', async () => {
  const calls = [];
  const n = navigationHarness({ routing: async (origin, destination, options) => {
    calls.push({ origin, destination, options });
  } });
  await n.setPreferences({ avoidStairs: true });
  assert.equal(calls.length, 0, 'do not create a route before a destination is selected');
  await n.start();
  assert.equal(calls.at(-1).options.avoidStairs, true);
  await n.position(0, 0.0002);
  const oldRoute = n.result.route;
  await n.setPreferences({ avoidStairs: false, avoidIndoorRoutes: true, avoidInaccessibleCrosswalks: true });
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).origin.longitude, 0.0002);
  assert.equal(calls.at(-1).options.avoidStairs, false);
  assert.equal(calls.at(-1).options.avoidIndoorRoutes, true);
  assert.equal(calls.at(-1).options.avoidInaccessibleCrosswalks, true);
  assert.notEqual(n.result.route, oldRoute);
  assert.equal(n.result.destinationBuilding, 'library');
  assert.equal(n.h.spoken.filter((item) => item.text.startsWith('Navigating to')).length, 1);
  n.result.handleCancelRoute();
  await n.flush();
  await n.setPreferences({ avoidStairs: true });
  assert.equal(calls.length, 2, 'cancelled navigation is not restarted');
});

test('a settings replan wins over an older route calculation', async () => {
  const calls = [];
  let releaseOld;
  const n = navigationHarness({ routing: async (_origin, _destination, options) => {
    calls.push(options.avoidStairs);
    if (calls.length === 1) await new Promise((resolve) => { releaseOld = resolve; });
  } });
  await n.start();
  assert.equal(n.result.route, null);
  await n.setPreferences({ avoidStairs: true });
  assert.deepEqual(calls, [false, true]);
  const latestRoute = n.result.route;
  assert.ok(latestRoute);
  releaseOld();
  await n.flush();
  assert.equal(n.result.route, latestRoute, 'the obsolete result must not replace the route');
});

test('an active hybrid route recalculates its indoor portion with the new stair setting', async () => {
  const choices = [];
  const n = navigationHarness({ indoorRouting: (_building, _room, _entrance, avoidStairs, offset) => {
    choices.push(avoidStairs);
    const endpoint = [0.001, avoidStairs ? 0.0011 : 0.0012];
    return {
      geometry: [[0.0009, 0.0009], endpoint],
      navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: endpoint }],
      distance: 20, duration: 10,
      destination: { latitude: endpoint[0], longitude: endpoint[1], label: 'Room 454' },
      indoor: { entryPointIndex: offset - 1, directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
    };
  } });
  await n.start();
  assert.deepEqual(choices, [false]);
  assert.equal(n.result.route.geometry.at(-1)[1], 0.0012);
  await n.setPreferences({ avoidStairs: true });
  assert.deepEqual(choices, [false, true]);
  assert.equal(n.result.route.geometry.at(-1)[1], 0.0011);
  assert.equal(n.result.route.destination.label, 'Room 454');
});

test('battery saver requests faster location updates while an indoor plan is active', async () => {
  const n = navigationHarness({ saver: true, indoorRouting: (_building, _room, _entrance, _avoidStairs, offset) => ({
    geometry: [[0.0009, 0.0009], [0.001, 0.001]],
    navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: [0.001, 0.001] }],
    distance: 20, duration: 10,
    destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
    indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'floor-1-entry', entryPointIndex: offset - 1, directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
  }) });
  await n.start();
  const outdoorWatch = n.positions.at(-1);
  assert.equal(outdoorWatch.options.accuracy, 2);
  assert.equal(outdoorWatch.options.timeInterval, 2000);
  assert.equal(outdoorWatch.options.distanceInterval, 2);

  n.result.onIndoorPositionChange(true, 'floor-1');
  await n.flush();
  const indoorWatch = n.positions.at(-1);
  assert.notEqual(indoorWatch, outdoorWatch);
  assert.equal(outdoorWatch.removed, true);
  assert.equal(indoorWatch.options.accuracy, 2);
  assert.equal(indoorWatch.options.timeInterval, 500);
  assert.equal(indoorWatch.options.distanceInterval, 0);

  n.result.onIndoorPositionChange(true, 'floor-2');
  await n.flush();
  assert.equal(n.positions.at(-1), indoorWatch, 'changing floors should not restart location tracking');

  n.result.onIndoorPositionChange(false);
  await n.flush();
  const restoredWatch = n.positions.at(-1);
  assert.equal(indoorWatch.removed, true);
  assert.notEqual(restoredWatch, indoorWatch);
  assert.equal(restoredWatch.options.accuracy, 2);
  assert.equal(restoredWatch.options.timeInterval, 2000);
  assert.equal(restoredWatch.options.distanceInterval, 2);
  assert.equal(n.positions.filter(watch => !watch.removed).length, 1);

  n.result.onIndoorPositionChange(true, 'floor-1');
  await n.flush();
  const activeWatch = n.positions.at(-1);
  n.result.handleCancelRoute();
  await n.flush();
  assert.equal(activeWatch.removed, true, 'cancelling indoor navigation removes its watcher');
  assert.equal(n.positions.at(-1).options.timeInterval, 10000);
  assert.equal(n.positions.at(-1).options.distanceInterval, 10);
  assert.equal(n.positions.filter(watch => !watch.removed).length, 1);
});

test('changing settings indoors replans from the current floor without an outdoor trip or building entry', async () => {
  const outdoorCalls = [], indoorCalls = [];
  const n = navigationHarness({
    routing: async (...args) => { outdoorCalls.push(args); },
    indoorRouting: (_building, _room, _entrance, _avoidStairs, offset) => ({
      geometry: [[0.0009, 0.0009], [0.001, 0.001]],
      navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: [0.001, 0.001] }],
      distance: 20, duration: 10,
      destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
      indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'floor-1-entry', entryPointIndex: offset - 1, directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
    }),
    indoorFloorRouting: (...args) => {
      indoorCalls.push(args);
      const origin = args[3];
      const geometry = [[origin.latitude, origin.longitude], [0.001, 0.001]];
      return {
        geometry, navigationPath: geometry.map(coordinate => ({ coordinate })), distance: 10, duration: 5,
        destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
        indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'floor-1-entry', entryPointIndex: 0, requiresEntry: false, directions: [], entryFloorId: 'floor-2', destinationFloorId: 'floor-4' },
      };
    },
  });
  await n.start();
  assert.equal(outdoorCalls.length, 1);
  await n.position(0.00095, 0.00096);
  n.result.onIndoorPositionChange(true, 'floor-2');
  await n.setPreferences({ avoidStairs: true });
  assert.equal(outdoorCalls.length, 1, 'indoor replanning must not call the outdoor router');
  assert.equal(indoorCalls.length, 1);
  const [building, room, floor, origin, avoidStairs, entryNode] = indoorCalls[0];
  assert.equal(building, 'unity-hall');
  assert.equal(room, 'floor-4-room-454');
  assert.equal(floor, 'floor-2');
  assert.equal(origin.latitude, 0.00095);
  assert.equal(origin.longitude, 0.00096);
  assert.equal(avoidStairs, true);
  assert.equal(entryNode, 'floor-1-entry');
  assert.equal(n.result.route.indoor.requiresEntry, false);
  assert.ok(n.result.routeSteps.every(step => !/enter (the )?building/i.test(step.instruction)));
});

test('an unexpected floor change replans indoors from that floor without returning to the entrance', async () => {
  const outdoorCalls = [], indoorCalls = [];
  const n = navigationHarness({
    routing: async (...args) => { outdoorCalls.push(args); },
    indoorRouting: (_building, _room, _entrance, _avoidStairs, offset) => ({
      geometry: [[0.0009, 0.0009], [0.001, 0.001]],
      navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: [0.001, 0.001] }],
      distance: 20, duration: 10,
      destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
      indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'floor-1-entry', entryPointIndex: offset - 1, directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
    }),
    indoorFloorRouting: (...args) => {
      indoorCalls.push(args);
      const origin = args[3];
      const geometry = [[origin.latitude, origin.longitude], [0.001, 0.001]];
      return {
        geometry, navigationPath: geometry.map(coordinate => ({ coordinate })), distance: 10, duration: 5,
        destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
        indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'floor-1-entry', entryPointIndex: 0, requiresEntry: false, directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
      };
    },
  });
  await n.start();
  await n.position(0.00095, 0.00096);
  n.result.onIndoorPositionChange(true, 'floor-4');
  n.result.onIndoorPositionChange(true, 'floor-5');
  await n.flush();
  assert.equal(outdoorCalls.length, 1, 'do not calculate another outdoor route');
  assert.equal(indoorCalls.length, 1);
  assert.equal(indoorCalls[0][2], 'floor-5');
  assert.equal(n.result.route.indoor.requiresEntry, false);
  assert.ok(n.result.routeSteps.every(step => !/enter (the )?building/i.test(step.instruction)));
});

test('a new room route started inside uses the chosen floor and skips the outdoor route', async () => {
  const indoorCalls = [], outdoorCalls = [];
  const n = navigationHarness({
    nearbyIndoorStart: () => ({ buildingName: 'Unity Hall', entranceNodeId: 'entry', floors: [
      { id: 'floor-1', label: 'Floor 1' }, { id: 'floor-4', label: 'Floor 4' },
    ] }),
    alert: (_title, _message, buttons) => buttons.find((button) => button.text === 'Inside' || button.text === 'Floor 4').onPress(),
    routing: async (...args) => { outdoorCalls.push(args); },
    indoorRouting: () => { throw new Error('should not route from entrance'); },
    indoorFloorRouting: (...args) => {
      indoorCalls.push(args);
      const origin = args[3];
      const geometry = [[origin.latitude, origin.longitude], [0.001, 0.001]];
      return { geometry, navigationPath: geometry.map(coordinate => ({ coordinate })), distance: 10, duration: 5,
        destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
        indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'entry', entryPointIndex: 0,
          requiresEntry: false, startFloorId: 'floor-4', entryFloorId: 'floor-1', destinationFloorId: 'floor-4', directions: [] } };
    },
  });
  await n.start(0.00095, 0.00096);
  assert.equal(outdoorCalls.length, 0);
  assert.equal(indoorCalls.length, 1);
  assert.equal(indoorCalls[0][2], 'floor-4');
  assert.equal(indoorCalls[0][3].latitude, 0.00095);
  assert.equal(n.result.route.indoor.requiresEntry, false);
});

test('leaving the building immediately replans an indoor-start route outdoors', async () => {
  const outdoorCalls = [], indoorCalls = [];
  const n = navigationHarness({
    nearbyIndoorStart: () => ({ buildingName: 'Unity Hall', entranceNodeId: 'entry', floors: [{ id: 'floor-4', label: 'Floor 4' }] }),
    alert: (_title, _message, buttons) => buttons.find(button => button.text === 'Inside' || button.text === 'Floor 4').onPress(),
    routing: async (...args) => { outdoorCalls.push(args); },
    indoorFloorRouting: (...args) => {
      indoorCalls.push(args);
      const origin = args[3], geometry = [[origin.latitude, origin.longitude], [0.001, 0.001]];
      return { geometry, navigationPath: geometry.map(coordinate => ({ coordinate })), distance: 10, duration: 5,
        destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
        indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'entry', entryPointIndex: 0,
          requiresEntry: false, startFloorId: 'floor-4', entryFloorId: 'floor-1', destinationFloorId: 'floor-4', directions: [] } };
    },
    indoorRouting: (_building, _room, _entrance, _avoidStairs, offset) => ({
      geometry: [[0.0009, 0.0009], [0.001, 0.001]],
      navigationPath: [{ coordinate: [0.0009, 0.0009] }, { coordinate: [0.001, 0.001] }],
      distance: 20, duration: 10,
      destination: { latitude: 0.001, longitude: 0.001, label: 'Room 454' },
      indoor: { buildingId: 'unity-hall', roomId: 'floor-4-room-454', entryNodeId: 'entry', entryPointIndex: offset - 1,
        directions: [], entryFloorId: 'floor-1', destinationFloorId: 'floor-4' },
    }),
  });
  await n.start(0.00095, 0.00096);
  n.result.onIndoorPositionChange(true, 'floor-4');
  await n.location(0.00095, 0.00096);
  assert.equal(outdoorCalls.length, 0);
  // The exit must supersede an indoor floor replan already in progress.
  n.result.onIndoorPositionChange(true, 'floor-5');
  n.result.onIndoorPositionChange(false);
  n.result.onIndoorBuildingExit();
  await n.flush();
  assert.equal(outdoorCalls.length, 1);
  assert.equal(indoorCalls.length, 2);
  assert.equal(outdoorCalls[0][0].latitude, 0.00095);
  assert.equal(outdoorCalls[0][0].longitude, 0.00096);
  assert.notEqual(n.result.route.indoor.requiresEntry, false);
  assert.ok(n.result.routeSteps.some(step => /enter the building/i.test(step.instruction)));
});

test('changing settings dismisses a stale alternative and replans under the new policy', async () => {
  const n = navigationHarness({ preferences: { avoidStairs: true }, routing: async (_origin, _destination, options) => {
    if (options.avoidStairs) throw new Error('No route');
  } });
  await n.start();
  assert.equal(n.result.routeAlternative.join(','), 'avoidStairs');
  await n.setPreferences({ avoidStairs: false });
  assert.equal(n.result.routeAlternative, null);
  assert.ok(n.result.route);
  assert.equal(n.result.destinationBuilding, 'library');
});

test('cancelling while a settings replan is pending cannot restore the route', async () => {
  let release;
  const n = navigationHarness({ routing: async (_origin, _destination, options) => {
    if (options.avoidStairs) await new Promise((resolve) => { release = resolve; });
  } });
  await n.start();
  await n.setPreferences({ avoidStairs: true });
  assert.ok(release);
  n.result.handleCancelRoute();
  await n.flush();
  release();
  await n.flush();
  assert.equal(n.result.route, null);
  assert.equal(n.result.destinationBuilding, '');
});

test('a saved background reroute cannot replace a route while settings are replanning', async () => {
  let restorePending = false, releaseRestore, releaseReplan;
  const n = navigationHarness({
    backgroundLoader: () => restorePending ? new Promise(resolve => { releaseRestore = resolve; }) : null,
    routing: async (_origin, _destination, options) => {
      if (options.avoidStairs) await new Promise(resolve => { releaseReplan = resolve; });
    },
  });
  await n.start();
  const initialRoute = n.result.route;
  assert.ok(initialRoute.navigationId);
  await n.setForeground(false);
  restorePending = true;
  await n.setForeground(true);
  assert.ok(releaseRestore, 'foreground restoration should be waiting for saved data');
  await n.setPreferences({ avoidStairs: true });
  assert.ok(releaseReplan, 'settings replan should be pending');
  const obsoleteGeometry = [[0, 0], [0.123, 0.456]];
  releaseRestore({
    navigationId: initialRoute.navigationId,
    revision: 999,
    reroutePlan: { geometry: obsoleteGeometry, distance: 1, duration: 1 },
    steps: [],
  });
  await n.flush();
  assert.equal(n.result.route, initialRoute, 'old background data must not replace the route during recalculation');
  releaseReplan();
  await n.flush();
  assert.notEqual(n.result.route, initialRoute);
  assert.notEqual(n.result.route.geometry, obsoleteGeometry);
  assert.equal(n.result.route.backgroundRevision, undefined);
});

