const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../src/utils/building-rooms.ts'), 'utf8');
let online = true, token = 'secret', requests = [], status = 200, payload, recoveries = 0, pingOk = true;
const context = {
  exports: {}, process: { env: {} },
  require(name) {
    if (name === 'expo-constants') return { __esModule: true, default: { expoConfig: { extra: { SERVER_IP: 'server', PORT: '8000' } } } };
    if (name === 'expo-secure-store') return { getItemAsync: async () => token };
    if (name === './server-status') return { isServerOnline: () => online, setServerOnline: value => { online = value; } };
    if (name === './backend-session') return { ensureBackendSession: async () => { recoveries++; token = 'recovered-token'; } };
    throw Error(name);
  },
  fetch: async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/auth/public-key')) return { ok: pingOk };
    return { status, ok: status === 200, json: async () => payload };
  },
};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, context);
const { fetchBuildingRooms, mergeBuildingRooms, fetchRoomCatalog, mergeRoomCatalog } = context.exports;
const building = { id: 'unity-hall', name: 'Unity Hall', entrances: [{ latitude: 1, longitude: 2 }] };

test('loads and validates authenticated choices for the requested building', async () => {
  online = true; token = 'secret'; status = 200; requests = [];
  payload = { building_id: 'unity-hall', rooms: [{ id: 'floor-1-room-148', name: 'Room 148', floor_id: 'floor-1', floor_label: 'Floor 1' }] };
  const rooms = await fetchBuildingRooms(building, new AbortController().signal);
  assert.equal(requests[0].url, 'http://server:8000/buildings/unity-hall/rooms');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer secret');
  assert.equal(rooms[0].name, 'Unity Hall 148');
  assert.equal(rooms[0].indoorBuildingId, 'unity-hall');
  assert.equal(rooms[0].indoorRoomId, 'floor-1-room-148');
  assert.equal(rooms[0].indoorFloor, 'Floor 1');
  assert.equal(rooms[0].entrances, building.entrances);
  payload.building_id = 'other';
  await assert.rejects(fetchBuildingRooms(building, new AbortController().signal), /Invalid room choices/);
});

test('rechecks a stale offline flag and recovers a missing backend session', async () => {
  requests = []; online = false; token = ''; pingOk = true; recoveries = 0; status = 200;
  payload = { building_id: 'unity-hall', rooms: [{ id: '101', name: 'Room 101', floor_id: 'f1', floor_label: 'Floor 1' }] };
  const rooms = await fetchBuildingRooms(building, new AbortController().signal);
  assert.equal(rooms[0].indoorRoomId, '101');
  assert.equal(requests[0].url, 'http://server:8000/auth/public-key');
  assert.equal(requests[1].url, 'http://server:8000/buildings/unity-hall/rooms');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer recovered-token');
  assert.equal(recoveries, 1);
});

test('unreachable, missing building, rejected session and cancelled requests are handled', async () => {
  requests = []; online = false; token = 'secret'; pingOk = false;
  await assert.rejects(fetchBuildingRooms(building, new AbortController().signal), /server is unavailable/);
  assert.equal(requests.length, 1, 'do not request rooms until the server is reachable');
  requests = []; online = true;
  const controller = new AbortController(); controller.abort();
  assert.equal(await fetchBuildingRooms(building, controller.signal), null);
  assert.equal(requests.length, 0);
  status = 404;
  assert.equal((await fetchBuildingRooms(building, new AbortController().signal)).length, 0);
  status = 500;
  await assert.rejects(fetchBuildingRooms(building, new AbortController().signal), /could not be loaded/);
  status = 401;
  await assert.rejects(fetchBuildingRooms(building, new AbortController().signal), /session could not be verified/);
});

test('room choices enter both nested selector and flattened navigation destinations', () => {
  const old = { id: 'old', indoorBuildingId: building.id, indoorRoomId: 'old' };
  const room = { id: 'room', name: 'Room', indoorBuildingId: building.id, indoorRoomId: 'room' };
  const conflict = { ...room, id: 'other-building' };
  const buildings = [{ ...building, indoorRooms: [old] }, old, { id: 'other-building', name: 'Other', entrances: [] }];
  const merged = mergeBuildingRooms(buildings, building.id, [room, conflict]);
  assert.equal(merged.find(item => item.id === building.id).indoorRooms[0].id, 'room');
  assert.equal(merged.filter(item => item.indoorRoomId).length, 1);
  assert.equal(merged.find(item => item.id === 'room').indoorBuildingId, building.id);
});

// Render the real picker with minimal native components, while retaining React
// state across renders so selection exercises the same callbacks as the app.
function pickerHarness(destinations, accessibilityControls = false, platform = 'android', roomCatalogStatus = 'ready') {
  const slots = [];
  let cursor = 0, tree;
  const selections = [];
  const react = {
    memo: component => component,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback: callback => callback,
    useEffect() {},
  };
  react.default = react;
  react.__esModule = true;
  const jsx = (type, props) => ({ type, props });
  const native = {
    Platform: { OS: platform }, StyleSheet: { create: styles => styles },
    useWindowDimensions: () => ({ fontScale: 1 }), Keyboard: { dismiss() {} },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Modal: 'Modal', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput',
    TouchableOpacity: 'TouchableOpacity', View: 'View', Alert: { alert() {} },
  };
  const searchContext = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/utils/destination-search.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, searchContext);
  const pickerExports = {};
  const source = fs.readFileSync(path.join(__dirname, '../src/components/building-picker.tsx'), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020,
  } }).outputText, {
    exports: pickerExports, setTimeout, clearTimeout,
    require(name) {
      if (name === 'react') return react;
      if (name === 'react-native') return native;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (name === '@expo/vector-icons/Ionicons') return { default: 'Ionicons' };
      if (name === 'expo-router') return { useFocusEffect() {} };
      if (name === 'expo-secure-store') return { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} };
      if (name === 'expo-speech-recognition') return { useSpeechRecognitionEvent() {} };
      if (name === '../utils/destination-search') return searchContext.exports;
      if (name === '../utils/voice-routing-command') return { parseVoiceRoutingCommand() {} };
      if (name === '../utils/voice-map-command') return { parseVoiceMapCommand() {} };
      if (name === '../utils/map-logic') return { getSimilarityScore: () => 0 };
      if (name === '../context/settings-context') return { useSettings: () => ({ fontSize: 1, deviceAccessibility: {} }) };
      if (name === '../hooks/use-accessibility-preferences') return { useAccessibilityPreferences: () => ({}) };
      if (name === '../hooks/use-app-theme') return { useAppTheme: () => ({}) };
      if (name === '../theme/building-picker-theme') return { buildingPickerPresentation: () => ({ styles: value => value, color: value => value, colors: {} }) };
      if (name === '../hooks/use-color-vision-palette') return {
        useColorVisionPalette: () => ({ color: value => value, textColor: value => value, controlSurface: value => value, palette: {} }),
        useColorVisionStyles: styles => styles,
      };
      throw new Error(`Unexpected picker dependency: ${name}`);
    },
  });
  function render() {
    cursor = 0;
    tree = pickerExports.default({
      buildings: destinations, value: '', accessibilityControls, placeholder: 'Destination',
      onChange: id => selections.push(id), onCancel() {}, roomCatalogStatus,
      onRetryRoomCatalog() {}, onRoomsLoaded() {}, navigationSpeech: {}, onVoiceListeningChange: async () => {},
    });
    return tree;
  }
  function nodes(root, predicate) {
    if (Array.isArray(root)) return root.flatMap(child => nodes(child, predicate));
    if (!root || typeof root !== 'object') return [];
    return [...(predicate(root) ? [root] : []), ...nodes(root.props?.children, predicate)];
  }
  function find(predicate, root = tree) {
    const node = nodes(root, predicate)[0];
    assert.ok(node, 'expected picker control');
    return node;
  }
  function modal() { return find(node => node.type === 'Modal'); }
  function pressRow(name, root) {
    find(node => node.type === 'TouchableOpacity' && !node.props.accessibilityLabel &&
      nodes(node, child => child.type === 'Text' && child.props.children === name).length > 0, root).props.onPress();
    render();
  }
  render();
  return {
    selections, modal, render, nodes,
    openChooser() {
      if (accessibilityControls) {
        find(node => node.props?.accessibilityLabel === 'View saved locations').props.onPress();
        render();
        find(node => node.type === 'TouchableOpacity' && nodes(node, child => child.type === 'Text' && child.props.children === 'All Locations').length > 0, modal()).props.onPress();
        render();
        return;
      }
      find(node => node.type === 'TextInput').props.onFocus();
      render();
      find(node => node.type === 'TouchableOpacity' &&
        nodes(node, child => child.type === 'Text' && child.props.children === 'Choose a building').length > 0).props.onPress();
      render();
    },
    search(text) {
      const input = find(node => node.type === 'TextInput');
      input.props.onFocus();
      input.props.onChangeText(text);
      render();
    },
    pressRow,
  };
}

for (const accessibilityControls of [false, true]) {
  test(`chooser lists rooms with buildings and selection starts directly (accessible: ${accessibilityControls})`, () => {
    const destinations = mergeRoomCatalog([building], { buildings: [{ building_id: building.id, rooms: [
      { id: '148', name: 'Room 148', floor_id: 'f1', floor_label: 'Floor 1' },
      { id: '12', name: 'Room 12', floor_id: 'f1', floor_label: 'Floor 1' },
    ] }], unavailable_buildings: [] });
    const picker = pickerHarness(destinations, accessibilityControls);
    picker.openChooser();
    assert.equal(picker.modal().props.visible, true);
    const labels = picker.nodes(picker.modal(), node => node.type === 'Text').map(node => node.props.children);
    assert.ok(labels.includes('Unity Hall'));
    assert.ok(labels.includes('Unity Hall 148'));
    assert.ok(labels.indexOf('Unity Hall') < labels.indexOf('Unity Hall 12'));
    assert.ok(labels.indexOf('Unity Hall 12') < labels.indexOf('Unity Hall 148'));
    picker.pressRow('Unity Hall', picker.modal());
    assert.deepEqual(picker.selections, ['unity-hall']);
    assert.equal(picker.modal().props.visible, false, 'building selection must not open another page');
    picker.openChooser();
    picker.pressRow('Unity Hall 148', picker.modal());
    assert.deepEqual(picker.selections, ['unity-hall', '148']);
    assert.equal(picker.modal().props.visible, false);
  });
}

test('building remains selectable when the room catalog is unavailable', () => {
  const picker = pickerHarness([building], false, 'android', 'unavailable');
  picker.openChooser();
  picker.pressRow('Unity Hall', picker.modal());
  assert.deepEqual(picker.selections, ['unity-hall']);
  assert.equal(picker.modal().props.visible, false);
});

test('iOS waits for the chooser dismissal before starting a room route', () => {
  const destinations = mergeRoomCatalog([building], { buildings: [{ building_id: building.id, rooms: [
    { id: '148', name: 'Room 148', floor_id: 'f1', floor_label: 'Floor 1' },
  ] }], unavailable_buildings: [] });
  const picker = pickerHarness(destinations, false, 'ios');
  picker.openChooser();
  picker.pressRow('Unity Hall 148', picker.modal());
  assert.deepEqual(picker.selections, []);
  assert.equal(picker.modal().props.visible, false);
  picker.modal().props.onDismiss();
  assert.deepEqual(picker.selections, ['148']);
});

test('room search shows and selects catalog rooms without first selecting a building', () => {
  const destinations = mergeRoomCatalog([building], { buildings: [{ building_id: building.id, rooms: [
    { id: '148', name: 'Room 148', floor_id: 'f1', floor_label: 'Floor 1' },
  ] }], unavailable_buildings: [] });
  const picker = pickerHarness(destinations);
  picker.search('unity 148');
  picker.pressRow('Unity Hall 148');
  assert.deepEqual(picker.selections, ['148']);
});

test('one catalog request makes rooms searchable before choosing a building', async () => {
  online = true; token = 'secret'; status = 200; requests = [];
  payload = { buildings: [{ building_id: 'unity-hall', building_name: 'Unity Hall', rooms: [
    { id: 'floor-1-room-148', name: 'Room 148', floor_id: 'floor-1', floor_label: 'Floor 1' },
  ] }, { building_id: 'unmapped-building', rooms: [] }], unavailable_buildings: [] };
  const catalog = await fetchRoomCatalog(new AbortController().signal);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://server:8000/buildings/rooms');
  const destinations = mergeRoomCatalog([building], catalog);
  const searchContext = { exports: {} };
  const searchSource = fs.readFileSync(path.join(__dirname, '../src/utils/destination-search.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(searchSource, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText, searchContext);
  assert.equal(searchContext.exports.searchDestinations(destinations, 'unity 148')[0].id, 'floor-1-room-148');
  assert.equal(destinations.find(item => item.id === 'unity-hall').indoorRooms.length, 1);
});

test('catalog loading retains bundled rooms for absent or empty server buildings', () => {
  const saved = { id: 'old', indoorRoomId: 'old', indoorBuildingId: building.id };
  const existing = [{ ...building, indoorRooms: [saved] }, saved];
  assert.equal(mergeRoomCatalog(existing, { buildings: [], unavailable_buildings: ['unity-hall'] }).length, 2);
  const result = mergeRoomCatalog(existing, { buildings: [{ building_id: 'unity-hall', rooms: [] }], unavailable_buildings: [] });
  assert.equal(result.find(item => item.id === 'old'), saved);
});

test('navigation focus loads the catalog and cancels updates after leaving', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-room-catalog.ts'), 'utf8');
  let focusedEffect, resolve, updates = 0;
  const hookContext = { exports: {}, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === 'expo-router') return { useFocusEffect: callback => { focusedEffect = callback; } };
      if (name === 'react') return { useState: value => [value, () => {}], useCallback: callback => callback, useEffect() {} };
      if (name === '../utils/server-status') return { isServerOnline: () => true, subscribeServerStatus: () => () => {} };
      if (name === '../utils/building-rooms') return {
        fetchRoomCatalog: () => new Promise(done => { resolve = done; }), mergeRoomCatalog,
      };
      throw Error(name);
    },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText, hookContext);
  let destinations = [building];
  hookContext.exports.useRoomCatalog(true, update => { destinations = update(destinations); updates++; });
  const firstCleanup = focusedEffect();
  resolve({ buildings: [{ building_id: 'unity-hall', rooms: [
    { id: '148', name: 'Room 148', floor_id: 'f1', floor_label: 'Floor 1' },
  ] }], unavailable_buildings: [] });
  await new Promise(done => setImmediate(done));
  assert.equal(updates, 1);
  assert.equal(destinations.find(item => item.id === '148').name, 'Unity Hall 148');
  firstCleanup();
  const cleanup = focusedEffect();
  cleanup();
  resolve({ buildings: [], unavailable_buildings: [] });
  await new Promise(done => setImmediate(done));
  assert.equal(updates, 1);
});


test('room catalog retries on reconnection after an unavailable result', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-room-catalog.ts'), 'utf8');
  const slots = [];
  let cursor = 0, focusedEffect, focusedDependencies, listener, subscribed = 0, unsubscribed = 0, requests = 0, connected = false;
  const context = {
    exports: {}, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === 'expo-router') return { useFocusEffect: callback => { focusedEffect = callback; } };
      if (name === 'react') return {
        useState(initial) {
          const index = cursor++;
          if (!(index in slots)) slots[index] = initial;
          return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
        },
        useCallback(callback, dependencies) {
          if (dependencies.length === 3) focusedDependencies = dependencies;
          return callback;
        },
        useEffect(callback) { const cleanup = callback(); if (cleanup) context.cleanupSubscription = cleanup; },
      };
      if (name === '../utils/server-status') return {
        isServerOnline: () => connected,
        subscribeServerStatus: callback => { listener = callback; subscribed++; return () => { unsubscribed++; }; },
      };
      if (name === '../utils/building-rooms') return {
        fetchRoomCatalog: async () => {
          requests++;
          return requests === 1 ? null : { buildings: [{ building_id: building.id, rooms: [
            { id: '148', name: 'Room 148', floor_id: 'f1', floor_label: 'Floor 1' },
          ] }], unavailable_buildings: [] };
        },
        mergeRoomCatalog,
      };
      throw new Error(name);
    },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText, context);
  let destinations = [building];
  const setBuildings = update => { destinations = update(destinations); };
  const render = () => { cursor = 0; return context.exports.useRoomCatalog(true, setBuildings); };
  render();
  const firstCleanup = focusedEffect();
  await new Promise(done => setImmediate(done));
  assert.equal(render().status, 'unavailable');
  assert.equal(subscribed, 1);
  listener();
  render();
  assert.equal(focusedDependencies[2], 0, 'offline notifications must not trigger another catalog request');
  connected = true;
  listener();
  render();
  assert.equal(focusedDependencies[2], 1, 'server reconnection retries the catalog');
  firstCleanup();
  const retryCleanup = focusedEffect();
  await new Promise(done => setImmediate(done));
  assert.equal(render().status, 'ready');
  assert.equal(requests, 2);
  assert.equal(destinations.find(item => item.id === '148').name, 'Unity Hall 148');
  context.cleanupSubscription();
  assert.equal(unsubscribed, 1);
  retryCleanup();
});
