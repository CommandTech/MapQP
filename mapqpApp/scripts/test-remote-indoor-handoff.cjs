const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 };
function loadSource(file, context) {
  const source = fs.readFileSync(path.join(__dirname, '../src/utils', file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions }).outputText, context);
  return context.exports;
}
const directions = loadSource('navigation-directions.ts', { exports: {} });
let online = true, calls = [], response;
const remote = loadSource('remote-indoor-route.ts', {
  exports: {}, process: { env: {} },
  require(name) {
    if (name === 'expo-constants') return { __esModule: true, default: { expoConfig: { extra: { SERVER_IP: 'localhost', PORT: '8000' } } } };
    if (name === 'expo-secure-store') return { getItemAsync: async () => 'token' };
    if (name === './server-status') return { isServerOnline: () => online };
    if (name === './navigation-directions') return directions;
    throw Error(name);
  },
  fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => response }; },
});
const floor = (id) => ({ id, label: `Floor ${id.at(-1)}`, plan: { asset: `unity-hall/${id}`, widthPx: 100, heightPx: 100,
  placement: { topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 1.001 }, bottomLeft: { lat: 1.001, lng: 1 } } } });
const floorData = (id, transition) => ({ building_id: 'unity-hall', floor: floor(id),
  floor_levels: [{ id: 'floor-1', label: 'Floor 1' }, { id: 'floor-4', label: 'Floor 4' }],
  plan_data_uri: 'data:image/webp;base64,AA==', pressure_profile: { floors: [
    { floorId: 'floor-1', relativePressureHpa: 0 }, { floorId: 'floor-4', relativePressureHpa: 1.5 },
  ] }, route: { room_id: 'room-446', destination_floor_id: 'floor-4',
    geometry: [[1, 1.001], [1.0001, 1.001]], connection_counts: [2, 2],
    remaining_distance: 60, remaining_duration: 70, transition } });
const entrance = { latitude: 1, longitude: 1, label: 'Entrance' };
const pending = { buildingId: 'unity-hall', buildingName: 'Unity Hall', roomId: 'room-446', roomName: 'Unity Hall 446',
  entryFloorId: 'floor-1', entryPoint: entrance };
const point = coordinate => ({ coordinate, connectionCount: 1 });
const outdoor = { geometry: [[0.999, 1], [1, 1]], navigationPath: [point([0.999, 1]), point([1, 1])],
  origin: { latitude: .999, longitude: 1, label: 'You' }, destination: entrance,
  distance: 100, duration: 80, arrivalTime: 0, previewKey: 'room-446', navigationId: 'journey', pendingIndoor: pending };

test('requests only the current floor, after a verified server connection', async () => {
  calls = []; online = false;
  assert.equal(await remote.fetchRemoteIndoorFloor('unity-hall', 'floor-1', 'room-446', entrance, true, new AbortController().signal), null);
  assert.equal(calls.length, 0);
  online = true; response = floorData('floor-1', { kind: 'elevator', floor_id: 'floor-4', floor_label: 'Floor 4' });
  const data = await remote.fetchRemoteIndoorFloor('unity-hall', 'floor-1', 'room-446', entrance, true, new AbortController().signal);
  assert.equal(data.floor.id, 'floor-1');
  assert.match(calls[0].url, /\/buildings\/unity-hall\/floors\/floor-1\/route\?/);
  assert.match(calls[0].url, /avoid_stairs=true/);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token');
  response = floorData('floor-4', null);
  await assert.rejects(remote.fetchRemoteIndoorFloor('unity-hall', 'floor-1', 'room-446', entrance, true, new AbortController().signal), /Invalid indoor route/);
});

test('handoff preserves the outdoor leg and displays only the current floor', () => {
  const data = floorData('floor-1', { kind: 'elevator', floor_id: 'floor-4', floor_label: 'Floor 4' });
  const result = remote.applyRemoteIndoorFloor(outdoor, data, entrance, true);
  assert.equal(result.pendingIndoor, undefined);
  assert.equal(result.navigationId, 'journey');
  assert.equal(result.indoor.entryPointIndex, 1);
  assert.equal(result.indoor.remoteFloorId, 'floor-1');
  assert.equal(result.indoor.floors.length, 1);
  assert.equal(result.indoor.floors[0].id, 'floor-1');
  assert.equal(result.indoor.floorGeometry.length, 1);
  assert.equal(result.indoor.floorChanges[0].floorId, 'floor-4');
  assert.equal(result.indoor.avoidStairs, true);
  assert.equal(result.geometry[0][0], outdoor.geometry[0][0]);
  assert.equal(result.distance, 160);
  assert.match(result.indoor.directions.at(-1).instruction, /elevator to Floor 4/);
});

test('a detected floor change replaces the prior floor and keeps the same destination', () => {
  const first = remote.applyRemoteIndoorFloor(outdoor, floorData('floor-1', { kind: 'elevator', floor_id: 'floor-4', floor_label: 'Floor 4' }), entrance, false);
  const result = remote.applyRemoteIndoorFloor(first, floorData('floor-4', null), entrance, false);
  assert.equal(result.indoor.remoteFloorId, 'floor-4');
  assert.equal(result.indoor.floors.length, 1);
  assert.equal(result.indoor.floors[0].id, 'floor-4');
  assert.equal(result.indoor.entryFloorId, 'floor-1');
  assert.equal(result.indoor.requiresEntry, false);
  assert.equal(result.navigationId, 'journey');
  assert.equal(result.destination.label, 'Unity Hall 446');
});

test('a route starting inside does not ask the user to enter again', () => {
  const route = { ...outdoor, pendingIndoor: { ...pending, alreadyInside: true } };
  const result = remote.applyRemoteIndoorFloor(route, floorData('floor-4', null), entrance, false);
  assert.equal(result.indoor.requiresEntry, false);
});

test('pending indoor route never announces arrival at the entrance in the background', () => {
  const guidance = loadSource('background-guidance.ts', { exports: {} });
  const result = guidance.getBackgroundGuidance({ geometry: [[0, 0], [0, .001]], steps: [], destination: 'Room 446',
    units: 'metric', expiresAt: Date.now() + 1000, pendingIndoor: true }, 0, .001, 5);
  assert.equal(result.arrived, false);
  assert.match(result.body, /entrance/i);
});

test('an unbundled room keeps the outdoor entrance route as a pending indoor journey', () => {
  const filename = path.join(__dirname, '../src/utils/map-logic.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let branch;
  function visit(node) {
    if (ts.isIfStatement(node) && node.expression.getText(source) ===
        '!hasIndoorRoomRoutingData(selectedBuilding.indoorBuildingId, selectedBuilding.indoorRoomId)') branch = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(branch);
  const candidate = vm.runInNewContext(ts.transpileModule(`(function(){ ${branch} })()`, { compilerOptions }).outputText, {
    hasIndoorRoomRoutingData: () => false,
    selectedBuilding: { name: 'Unity Hall 446', indoorBuildingId: 'unity-hall', indoorRoomId: 'room-446' },
    buildings: [{ id: 'unity-hall', name: 'Unity Hall' }], entrance: { floor: 1 },
    outdoorRoute: outdoor, origin: outdoor.origin, destination: entrance, Number,
  });
  assert.equal(candidate.pendingIndoor.entryFloorId, 'floor-1');
  assert.equal(candidate.pendingIndoor.roomId, 'room-446');
  assert.equal(candidate.geometry, outdoor.geometry);
});

test('handoff starts only when eligible and ignores results after the destination changes', async () => {
  const filename = path.join(__dirname, '../src/utils/map-logic.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' &&
        node.arguments[0]?.getText(source).includes('fetchRemoteIndoorFloor(')) effect = node.arguments[0].getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(effect);
  let resolve, calls = 0, accepted = null;
  const ctx = {
    route: outdoor, requestedRemoteFloor: 'floor-1', shouldFetchRemoteFloor: false,
    indoorFix: { latitude: 1, longitude: 1 }, AbortController, setTimeout, clearTimeout, console,
    routeRequestIdRef: { current: 1 }, routePolicyRef: { current: { accessibleOnly: true } },
    routingPreferencesRef: { current: { avoidStairs: true } }, activeRouteRef: { current: outdoor },
    destinationBuildingRef: { current: 'room-446' }, isRouteCancelledRef: { current: false },
    indoorPositionRef: { current: null }, currentRouteIndexRef: { current: 1 },
    remoteAppliedRefresh: { current: 0 }, remoteRefresh: 0, offRouteCountRef: { current: 0 }, spokenStagesRef: { current: {} },
    fetchRemoteIndoorFloor: () => { calls++; return new Promise(done => { resolve = done; }); },
    applyRemoteIndoorFloor: remote.applyRemoteIndoorFloor, generateRouteDirections: directions.generateRouteDirections,
    setRoute(value) { accepted = value; }, setRouteSteps() {}, setCurrentRouteIndex() {}, setRemoteAttempt() {},
  };
  const run = () => vm.runInNewContext(ts.transpileModule(`(${effect})()`, { compilerOptions }).outputText, ctx);
  assert.equal(run(), undefined);
  assert.equal(calls, 0);
  ctx.shouldFetchRemoteFloor = true;
  let cleanup = run();
  assert.equal(calls, 1);
  resolve(floorData('floor-1', { kind: 'elevator', floor_id: 'floor-4', floor_label: 'Floor 4' }));
  await new Promise(done => setImmediate(done));
  assert.equal(accepted.indoor.remoteFloorId, 'floor-1');
  cleanup();

  accepted = null;
  cleanup = run();
  ctx.destinationBuildingRef.current = 'another-destination';
  resolve(floorData('floor-1', null));
  await new Promise(done => setImmediate(done));
  assert.equal(accepted, null);
  cleanup();
});

test('handoff requires an active route, server connection and a fresh accurate fix near the entrance', () => {
  const filename = path.join(__dirname, '../src/utils/map-logic.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = ['indoorFix', 'fixUsable', 'pendingNear', 'pendingAtEntrance', 'requiresPendingFloorConfirmation', 'remoteCurrentFloor', 'remoteNear', 'requestedRemoteFloor', 'shouldFetchRemoteFloor'];
  const declarations = {};
  function visit(node) {
    if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(source))) declarations[node.name.getText(source)] = node.initializer.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(names.every(name => declarations[name]));
  const program = names.map(name => `const ${name} = ${declarations[name]};`).join('\n') + '\nshouldFetchRemoteFloor;';
  const evaluate = (changes = {}) => vm.runInNewContext(ts.transpileModule(program, { compilerOptions }).outputText, {
    route: outdoor, coordinates: { indoorPresenceFix: { latitude: 1.00018, longitude: 1, timestamp: Date.now(), accuracy: 5 } },
    BASE_MAX_SAMPLE_AGE_MS: 20000, getDistanceFromLatLonInMeters: directions.getDistanceFromLatLonInMeters,
    isNearIndoorFloor: () => false, detectedIndoorFloor: undefined, remoteRefresh: 0, remoteAppliedRefresh: { current: 0 },
    pendingReachedEntranceRef: { current: null }, confirmedPendingFloorFor: null,
    serverOnline: true, trackingEnabled: true, ...changes,
  });
  assert.equal(evaluate(), true);
  assert.equal(evaluate({ serverOnline: false }), false);
  assert.equal(evaluate({ trackingEnabled: false }), false);
  assert.equal(evaluate({ route: null }), false);
  assert.equal(evaluate({ coordinates: { indoorPresenceFix: { latitude: 1, longitude: 1, timestamp: Date.now(), accuracy: 5 } } }), true,
    'load the known entrance floor automatically at the entrance');
  assert.equal(evaluate({ pendingReachedEntranceRef: { current: 'journey' } }), false,
    'confirm the current floor after the user has moved past the entrance');
  assert.equal(evaluate({ coordinates: { indoorPresenceFix: { latitude: 1, longitude: 1, timestamp: Date.now(), accuracy: 5 } },
    confirmedPendingFloorFor: 'journey' }), true);
  assert.equal(evaluate({ coordinates: { indoorPresenceFix: { latitude: 1.001, longitude: 1, timestamp: Date.now(), accuracy: 5 } } }), false);
  assert.equal(evaluate({ coordinates: { indoorPresenceFix: { latitude: 1, longitude: 1, timestamp: Date.now() - 30000, accuracy: 5 } } }), false);
  assert.equal(evaluate({ coordinates: { indoorPresenceFix: { latitude: 1, longitude: 1, timestamp: Date.now(), accuracy: 50 } } }), false);
});

test('manual floor choice reports the selected current floor and clears the previous plan', () => {
  const filename = path.join(__dirname, '../src/components/location-map.tsx');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'chooseRemoteFloor') handler = node.initializer.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(handler);
  let buttons, selected, notified, injected;
  const choose = vm.runInNewContext(ts.transpileModule(`(${handler})`, { compilerOptions }).outputText, {
    route: { indoor: { remoteFloorLevels: [{ id: 'floor-1', label: 'Floor 1' }, { id: 'floor-4', label: 'Floor 4' }] } },
    indoorRouteKey: 'building|room|entry', indoorNavigationActiveRef: { current: true },
    indoorFloorRef: { current: 'floor-1' }, setActiveIndoorFloor(value) { selected = value; },
    indoorPositionCallbackRef: { current: (_active, floor) => { notified = floor; } },
    webViewRef: { current: { injectJavaScript(value) { injected = value; } } },
    Alert: { alert(_title, _message, options) { buttons = options; } }, JSON,
  });
  choose();
  buttons[1].onPress();
  assert.equal(selected.floorId, 'floor-4');
  assert.equal(notified, 'floor-4');
  assert.match(injected, /setIndoorFloor\("floor-4"\)/);
});
