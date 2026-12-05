const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { syntheticRoomPackages } = require('./fixtures/synthetic-room-catalog.cjs');

const pickerSource = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/components/building-picker.tsx'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;
const search = loadIndoor('destination-search');

function nodes(root, predicate) {
  if (Array.isArray(root)) return root.flatMap((child) => nodes(child, predicate));
  if (!root || typeof root !== 'object') return [];
  return [...(predicate(root) ? [root] : []), ...nodes(root.props?.children, predicate)];
}

function caption(root) {
  if (Array.isArray(root)) return root.map(caption).join('');
  if (typeof root === 'string') return root;
  return root?.props ? caption(root.props.children) : '';
}

async function picker({
  accessibilityControls = false, platform = 'ios', active = '', valueLabel = '', privateData = true, screenReaderEnabled = false, routeRooms = false, recentData = ['unity'],
} = {}) {
  const slots = [];
  const effects = [];
  const keyboardHandlers = {};
  const frames = new Map();
  const speech = {};
  const focused = [];
  const selections = [];
  const writes = [];
  const spoken = [];
  const preferences = [];
  const mapCommands = [];
  const packages = privateData ? syntheticRoomPackages() : [];
  let value = active;
  let cancelCount = 0;
  let cursor = 0;
  let lastFrame = 0;
  let didFocus = false;
  let keyboardVisible = false;
  let tree;

  const react = {
    memo: (component) => component,
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect(callback, deps) {
      const index = cursor++;
      const prior = slots[index];
      if (!prior || !deps || deps.some((dep, i) => !Object.is(dep, prior[i]))) effects.push(callback);
      slots[index] = deps ?? [];
    },
  };
  react.default = react;
  react.__esModule = true;
  const jsx = (type, props) => ({ type, props });
  const native = {
    Platform: { OS: platform }, StyleSheet: { create: (styles) => styles },
    useWindowDimensions: () => ({ fontScale: 1, height: 850 }),
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Keyboard: {
      dismiss() {},
      isVisible: () => keyboardVisible,
      addListener(event, callback) { keyboardHandlers[event] = callback; return { remove() {} }; },
    },
    AccessibilityInfo: { sendAccessibilityEvent(node, event) { if (event === 'focus') focused.push(node.label); } },
    Modal: 'Modal', ScrollView: 'ScrollView', SectionList: 'SectionList', Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable',
    TouchableOpacity: 'TouchableOpacity', View: 'View', Alert: { alert() {} },
  };
  const exports = {};
  vm.runInNewContext(pickerSource, {
    exports, setTimeout, clearTimeout,
    requestAnimationFrame(fn) { const id = ++lastFrame; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    require(name) {
      if (name === 'react') return react;
      if (name === 'react-native') return native;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (name === 'expo-router') return { useFocusEffect(callback) { if (!didFocus) { didFocus = true; callback(); } } };
      if (name === '@expo/vector-icons/Ionicons') return 'Ionicons';
      if (name === 'expo-secure-store') return {
        getItemAsync: async (key) => JSON.stringify(key === 'wpi_map_recent_searches' ? recentData : ['unity']),
        setItemAsync: async (key, entry) => { writes.push([key, entry]); },
        deleteItemAsync: async (key) => { writes.push([key, null]); },
      };
      if (name === 'expo-speech-recognition') return {
        ExpoSpeechRecognitionModule: {
          stop() {}, start() {}, isRecognitionAvailable: async () => true,
          requestPermissionsAsync: async () => ({ granted: true }),
        },
        useSpeechRecognitionEvent: (event, handler) => { speech[event] = handler; },
      };
      if (name === '../hooks/use-app-theme') return { useAppTheme: () => ({}) };
      if (name === '../theme/building-picker-theme') return {
        buildingPickerPresentation: () => ({ styles: (styles) => styles, color: (value) => value, colors: {}, tokens: {} }),
      };
      if (name === '../hooks/use-color-vision-palette') return {
        useColorVisionStyles: (styles) => styles,
        useColorVisionPalette: () => ({ color: (value) => value, textColor: (value) => value,
          controlSurface: (value) => value, palette: {}, monochrome: false }),
      };
      if (name === '../utils/map-logic') return { getSimilarityScore: () => 0.9 };
      if (name === '../utils/voice-routing-command') return {
        parseVoiceRoutingCommand: (value) => value === 'avoid stairs' ? { preference: 'avoidStairs', enabled: true } : null,
      };
      if (name === '../utils/voice-map-command') return { parseVoiceMapCommand: (value) => value === 'zoom in' ? 'zoom-in' : null };
      if (name === '../context/settings-context') return {
        useSettings: () => ({ fontSize: 1, deviceAccessibility: { boldTextEnabled: false },
          configureRoutingPreferences: async (change) => { preferences.push({ ...change }); } }),
      };
      if (name === '../hooks/use-accessibility-preferences') return {
        useAccessibilityPreferences: () => ({ reduceMotionEnabled: true, screenReaderEnabled }),
      };
      if (name === '../indoor/private-data') return { loadPrivateIndoorData: () => ({ packages }) };
      if (name === '../indoor/destination-search') return search;
      throw Error(`Unexpected dependency: ${name}`);
    },
  });
  const buildings = [{ id: 'unity', name: 'Unity Hall' }, { id: 'gym', name: 'Gym' }];
  const routedRooms = [];
  const callbacks = {
    onSelectRoom: routeRooms ? (room) => { routedRooms.push(room.destination); return true; } : undefined,
    onChange(id) { value = id; selections.push(id); },
    onCancel() { value = ''; cancelCount++; },
    onVoiceListeningChange: async () => {},
    onVoiceMapCommand: async (command) => { mapCommands.push(command); return 'Moved map'; },
    navigationSpeech: { feedbackReporter: () => (message) => { spoken.push(message); return true; } },
  };

  function render() {
    cursor = 0;
    tree = exports.default({ buildings, value, valueLabel, accessibilityControls, placeholder: 'Destination', ...callbacks });
    for (const node of nodes(tree, (item) => !!item.props?.ref)) {
      node.props.ref.current = { label: node.props.accessibilityLabel,
        scrollTo() {}, focus() {}, isFocused: () => true };
    }
    while (effects.length) effects.shift()();
  }

  function byLabel(label) {
    const node = nodes(tree, ({ props }) => props?.accessibilityLabel === label)[0];
    assert.ok(node, `Missing label: ${label}`);
    return node;
  }

  function byCaption(label) {
    const node = nodes(tree, (item) =>
      ['Pressable', 'TouchableOpacity'].includes(item.type) && caption(item) === label)[0];
    assert.ok(node, `Missing button: ${label}`);
    return node;
  }

  function input() {
    const label = active ? 'Search rooms' : accessibilityControls ? 'Search destinations' : 'Destination';
    return byLabel(label);
  }

  function runFrames() {
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback();
    }
  }

  render();
  await Promise.resolve();
  render();
  return {
    selections, writes, routedRooms, focused, spoken, mapCommands, preferences, render, byLabel, byCaption, input,
    get value() { return value; },
    get cancelCount() { return cancelCount; },
    hasText(text) { return nodes(tree, (node) => node.type === 'Text' && caption(node).includes(text)).length > 0; },
    visualOrder() {
      return nodes(tree, (node) => node.type === 'Text' || node.type === 'TextInput')
        .map((node) => node.type === 'TextInput' ? '<search input>' : caption(node));
    },
    roomLabels() { return nodes(tree, (node) => node.type === 'Pressable').map(({ props }) => props.accessibilityLabel); },
    type(query) {
      input().props.onFocus?.();
      input().props.onChangeText(query);
      render();
    },
    press(label) { byCaption(label).props.onPress(); render(); },
    preview(label) {
      byLabel(label).props.onPress();
      render();
      const heading = nodes(tree, (node) => node.type === 'View' && node.props.accessibilityRole === 'header')[0];
      heading.props.onLayout();
      runFrames();
    },
    back(label) {
      byLabel('Back to results').props.onPress();
      render();
      byLabel(label).props.onLayout({ nativeEvent: { layout: { y: 160 } } });
      runFrames();
    },
    keyboardShown() { keyboardVisible = true; },
    keyboardHidden() { keyboardVisible = false; keyboardHandlers.keyboardDidHide?.(); runFrames(); },
    async voice(transcript) {
      const mic = nodes(tree, ({ props }) => ['Voice Search', 'Start voice command'].includes(props?.accessibilityLabel))[0] ??
        byCaption('Speak');
      await mic.props.onPress();
      await Promise.resolve();
      // Standard wraps the async handler in void, so drain its permission/audio promises.
      await new Promise((resolve) => setImmediate(resolve));
      render();
      speech.result({ isFinal: true, results: [{ transcript }] });
      speech.end();
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    modal() { return nodes(tree, ({ type }) => type === 'Modal')[0]; },
  };
}

const mappedLabel = 'Room 235, Studio, Unity Hall, Floor 2';
const unmappedLabel = 'Room 241, Unity Hall, Floor 2, Doorway not mapped';

for (const accessibilityControls of [false, true]) {
  const mode = accessibilityControls ? 'Accessible' : 'Standard';
  test(`${mode} room preview retains the query, moves screen reader focus, and makes zero route requests`, async () => {
    const app = await picker({ accessibilityControls, screenReaderEnabled: true });
    if (accessibilityControls) {
      app.byLabel('View saved locations');
      app.byCaption('Speak');
      app.press('Search destinations');
    }
    app.type('Unity Hall 235');
    assert.equal(app.roomLabels()[0], mappedLabel);
    app.keyboardShown();
    app.preview(mappedLabel);
    assert.ok(app.hasText('Indoor navigation is unavailable.'));
    assert.ok(app.hasText('Public and wheelchair access are unconfirmed.'));
    assert.deepEqual(app.focused, []);
    app.keyboardHidden();
    assert.deepEqual(app.focused, ['Room 235, Unity Hall, Floor 2']);
    app.back(mappedLabel);
    assert.equal(app.input().props.value, 'Unity Hall 235');
    assert.equal(app.focused.at(-1), mappedLabel);
    assert.deepEqual(app.selections, []);
    assert.equal(app.cancelCount, 0);
    assert.deepEqual(app.writes, []);
  });

  test(`${mode} previews and clears an unmapped room`, async () => {
    const app = await picker({ accessibilityControls, platform: 'android' });
    if (accessibilityControls) app.press('Search destinations');
    app.type('241');
    app.preview(unmappedLabel);
    assert.ok(app.hasText('Doorway not mapped.'));
    app.byLabel('Clear room selection').props.onPress();
    app.render();
    assert.equal(app.input().props.value, '');
    assert.equal(app.cancelCount, 0);
  });

  test(`${mode} hides room search while an outdoor destination is selected`, async () => {
    const app = await picker({ accessibilityControls, active: 'gym', platform: 'android' });
    assert.equal(app.hasText('Search rooms'), false);
    assert.equal(app.value, 'gym');
    assert.equal(app.cancelCount, 0);
  });

  test(`${mode} hides the room search button while an indoor destination is selected`, async () => {
    const app = await picker({ accessibilityControls, valueLabel: 'Unity Hall Room 232', platform: 'android' });
    assert.equal(app.hasText('Search rooms'), false);
    assert.equal(app.hasText('Search destinations'), false);
    assert.equal(app.cancelCount, 0);
  });

  test(`${mode} guards recognized literal room numbers and retains ordinary spoken building selection`, async () => {
    const app = await picker({ accessibilityControls });
    await app.voice('Unity Hall room 235A.');
    assert.deepEqual(app.selections, []);
    assert.ok(app.hasText('Use text search to find that room.'));
    assert.deepEqual(app.writes, []);
    await app.voice('Unity Hall');
    assert.deepEqual(app.selections, ['unity']);
  });
}

test('partial room results can be expanded, and building-only text searches keep their building result', async () => {
  const app = await picker();
  app.type('2');
  assert.equal(app.roomLabels().length, 12);
  app.press('Show more rooms');
  assert.equal(app.roomLabels().length, 20);
  app.type('Unity Hall');
  assert.deepEqual(app.roomLabels(), []);
  app.press('Unity Hall');
  assert.deepEqual(app.selections, ['unity']);
});

test('empty packages leave Standard text search and Accessible Saved modal functional', async () => {
  const standard = await picker({ privateData: false });
  standard.type('Unity');
  assert.deepEqual(standard.roomLabels(), []);
  standard.press('Unity Hall');
  assert.deepEqual(standard.selections, ['unity']);
  const accessible = await picker({ accessibilityControls: true, privateData: false });
  assert.equal(accessible.hasText('Search destinations'), false);
  accessible.byLabel('View saved locations').props.onPress();
  accessible.render();
  appSelectSaved(accessible);
  assert.deepEqual(accessible.selections, []);
  accessible.modal().props.onDismiss();
  assert.deepEqual(accessible.selections, ['unity']);
});

function appSelectSaved(app) {
  const row = nodes(app.modal(), (node) => node.type === 'TouchableOpacity' && caption(node) === 'Unity Hall')[0];
  assert.ok(row);
  row.props.onPress();
  app.render();
  assert.equal(app.modal().props.visible, false);
}

test('Accessible spoken cancellation, routing preferences, and map commands retain priority', async () => {
  const app = await picker({ accessibilityControls: true, active: 'gym' });
  await app.voice('avoid stairs');
  await app.voice('zoom in');
  await app.voice('cancel route');
  assert.deepEqual(app.preferences, [{ avoidStairs: true }]);
  assert.deepEqual(app.mapCommands, ['zoom-in']);
  assert.equal(app.cancelCount, 1);
  assert.deepEqual(app.selections, []);
});


test('rooms can be saved from the building chooser and appear in saved locations', async () => {
  const app = await picker({ platform: 'android' });
  app.input().props.onFocus();
  app.render();
  app.press('Choose a building');
  const unity = nodes(app.modal(), node => node.type === 'TouchableOpacity' && caption(node) === 'Unity Hall')[0];
  unity.props.onPress();
  app.render();
  const sectionList = nodes(app.modal(), node => node.type === 'SectionList')[0];
  const section = sectionList.props.sections[0];
  const room = section.data.find(entry => entry.room.number === '235');
  const row = sectionList.props.renderItem({ item: room });
  const save = nodes(row, node => node.props?.accessibilityLabel === 'Save Unity Hall Room 235')[0];
  assert.ok(save);
  save.props.onPress();
  app.render();
  assert.ok(app.writes.some(([key, value]) => key === 'wpi_map_saved_rooms' && value.includes('room-235')));
  const back = nodes(sectionList.props.ListHeaderComponent, node => node.type === 'TouchableOpacity' && caption(node) === 'All buildings')[0];
  back.props.onPress();
  app.render();
  const savedTab = nodes(app.modal(), node => node.props?.accessibilityRole === 'tab' && caption(node).startsWith('Saved ('))[0];
  savedTab.props.onPress();
  app.render();
  assert.ok(nodes(app.modal(), node => node.props?.accessibilityLabel === 'Unity Hall, Room 235, Floor 2, No mapped route from an entrance').length);
});

for (const accessibilityControls of [false, true]) {
  test(`${accessibilityControls ? 'Accessible' : 'Standard'} routed rooms join building recents and are deduplicated`, async () => {
    const app = await picker({ accessibilityControls, platform: 'android', routeRooms: true });
    if (accessibilityControls) app.press('Search destinations');
    app.type('Unity Hall 235');
    app.byLabel(mappedLabel).props.onPress();
    app.render();
    let stored = JSON.parse(app.writes.filter(([key]) => key === 'wpi_map_recent_searches').at(-1)[1]);
    assert.deepEqual(stored, [{ kind: 'room', buildingId: 'unity', roomId: 'room-235' }, 'unity']);
    if (accessibilityControls) app.press('Search destinations');
    app.type('');
    const recent = 'Unity Hall, Room 235, Floor 2, No mapped route from an entrance';
    app.byLabel(recent).props.onPress();
    app.render();
    stored = JSON.parse(app.writes.filter(([key]) => key === 'wpi_map_recent_searches').at(-1)[1]);
    assert.deepEqual(stored, [{ kind: 'room', buildingId: 'unity', roomId: 'room-235' }, 'unity']);
    assert.equal(app.routedRooms.length, 2);
  });
}


test('stored room recents restore and clear alongside legacy building recents', async () => {
  const recentData = [{ kind: 'room', buildingId: 'unity', roomId: 'room-235' }, 'gym'];
  const app = await picker({ platform: 'android', routeRooms: true, recentData });
  app.type('');
  app.byLabel('Unity Hall, Room 235, Floor 2, No mapped route from an entrance');
  app.byCaption('Gym');
  app.byLabel('Clear recent searches').props.onPress();
  app.render();
  assert.equal(app.hasText('Recent Searches'), false);
  assert.ok(app.writes.some(([key, value]) => key === 'wpi_map_recent_searches' && value === null));
});

test('saved locations appear above search while recent searches are hidden and return when closed', async () => {
  const app = await picker({ recentData: ['gym'] });
  app.type('');
  assert.ok(app.hasText('Recent Searches'));
  app.byCaption('Gym');

  app.byLabel('Saved Locations').props.onPress();
  app.render();
  assert.equal(app.hasText('Recent Searches'), false);
  app.byCaption('Unity Hall');
  const order = app.visualOrder();
  const savedIndex = order.indexOf('Saved Locations');
  const savedBuildingIndex = order.indexOf('Unity Hall', savedIndex);
  const inputIndex = order.indexOf('<search input>');
  assert.ok(savedIndex >= 0 && savedIndex < inputIndex, `Saved locations must precede the search input: ${order}`);
  assert.ok(savedBuildingIndex > savedIndex && savedBuildingIndex < inputIndex, `Saved destinations must precede the search input: ${order}`);

  app.byLabel('Saved Locations').props.onPress();
  app.render();
  assert.ok(app.hasText('Recent Searches'));
  app.byCaption('Gym');
});
