// The landing warm-up location watch runs only while its screen is focused, with unchanged options, and records its
// ownership in development traces. One-time permission requests are unchanged.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const flush = () => new Promise(resolve => setImmediate(resolve));

function harness({ granted = true, deferWatch = false } = {}) {
  const calls = { permission: 0, speech: 0, notifications: 0, watches: [], saved: [], logs: [] };
  let pendingWatch = [];
  const Location = {
    Accuracy: { Balanced: 3 },
    requestForegroundPermissionsAsync: async () => { calls.permission++; return { status: granted ? 'granted' : 'denied' }; },
    watchPositionAsync: (options, callback) => {
      const watch = { options, callback, removed: false, remove() { this.removed = true; } };
      calls.watches.push(watch);
      if (!deferWatch) return Promise.resolve(watch);
      return new Promise(resolve => pendingWatch.push(() => resolve(watch)));
    },
  };
  // A minimal hook runtime: state slots, effects with dependencies and cleanups.
  let focused = true;
  const slots = [], effects = [];
  let cursor = 0, effectCursor = 0, dirty = false;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { if (slots[index] !== value) { slots[index] = value; dirty = true; } }];
    },
    useEffect(effect, deps) {
      const index = effectCursor++;
      const previous = effects[index];
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        previous?.cleanup?.();
        effects[index] = { deps, cleanup: undefined, run: effect };
      } else effects[index].run = undefined;
    },
  };
  const automation = {
    fieldGpsWatch: owner => (status, detail) => calls.logs.push({ owner, status, detail }),
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-location-warmup.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  const dependencies = {
    react, 'expo-router': { useIsFocused: () => focused }, 'expo-location': Location,
    'expo-secure-store': { setItemAsync: async (key, value) => { calls.saved.push({ key, value: JSON.parse(value) }); } },
    'expo-notifications': { getPermissionsAsync: async () => ({ granted: true }) },
    '@react-native-async-storage/async-storage': { default: { getItem: async () => null, setItem: async () => {} } },
    'react-native': { Platform: { OS: 'ios' } },
    '../indoor/automation-session': automation,
    'expo-speech-recognition': { ExpoSpeechRecognitionModule: { requestPermissionsAsync: async () => { calls.speech++; } } },
  };
  vm.runInNewContext(js, { exports, console, Promise, JSON, require: name => {
    if (!(name in dependencies)) throw Error(`Unexpected import ${name}`);
    return dependencies[name];
  } });
  const render = () => {
    do {
      dirty = false; cursor = 0; effectCursor = 0;
      exports.useLocationWarmup(false);
      for (const effect of effects) if (effect?.run) { const run = effect.run; effect.run = undefined; effect.cleanup = run(); }
    } while (dirty);
  };
  const settle = async () => { for (let i = 0; i < 5; i++) { await flush(); render(); } };
  return { calls, render, settle, exports, setFocused: value => { focused = value; render(); },
    unmount: () => { for (const effect of effects) effect?.cleanup?.(); },
    resolveWatches: () => { for (const resolve of pendingWatch.splice(0)) resolve(); } };
}

test('warm-up keeps its options and permission order, and runs only while focused', async () => {
  const h = harness();
  h.render(); await h.settle();
  assert.equal(h.calls.permission, 1);
  assert.equal(h.calls.speech, 1);
  assert.equal(h.calls.watches.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.watches[0].options)), { accuracy: 3, timeInterval: 250, distanceInterval: 1, mayShowUserSettingsDialog: true },
    'accuracy and intervals are unchanged');
  // A reading refreshes the cached last location used for navigation startup.
  h.calls.watches[0].callback({ coords: { latitude: 42.27, longitude: -71.81 } });
  await flush();
  assert.deepEqual(h.calls.saved, [{ key: 'wpi_map_last_location', value: { latitude: 42.27, longitude: -71.81 } }]);
  // A navigation screen opens on top: the warm-up watch stops.
  h.setFocused(false);
  assert.equal(h.calls.watches[0].removed, true);
  h.calls.watches[0].callback({ coords: { latitude: 1, longitude: 1 } });
  await flush();
  assert.equal(h.calls.saved.length, 1, 'no cache writes after blur');
  // Returning resumes it without asking for permissions again.
  h.setFocused(true); await h.settle();
  assert.equal(h.calls.watches.length, 2);
  assert.equal(h.calls.watches[1].removed, false);
  assert.equal(h.calls.permission, 1); assert.equal(h.calls.speech, 1);
  h.unmount();
  assert.equal(h.calls.watches[1].removed, true);
  // Ownership and lifecycle are recorded for development traces.
  assert.deepEqual(h.calls.logs.map(log => `${log.owner}:${log.status}`), [
    'landing-warm-up:subscribing', 'landing-warm-up:watching', 'landing-warm-up:stopped',
    'landing-warm-up:subscribing', 'landing-warm-up:watching', 'landing-warm-up:stopped']);
});

test('a watch created after focus was lost is removed at once; denied permission never watches', async () => {
  const h = harness({ deferWatch: true });
  h.render(); await h.settle();
  assert.equal(h.calls.watches.length, 1);
  h.setFocused(false);
  h.resolveWatches(); await h.settle();
  assert.equal(h.calls.watches[0].removed, true, 'late native watch removed');
  assert.ok(!h.calls.logs.some(log => log.status === 'watching'));
  const denied = harness({ granted: false });
  denied.render(); await denied.settle();
  assert.equal(denied.calls.watches.length, 0);
  denied.setFocused(false); denied.setFocused(true); await denied.settle();
  assert.equal(denied.calls.permission, 1, 'no repeated permission prompt on refocus');
  assert.equal(denied.calls.watches.length, 0);
});

test('the protected loading screen still uses the unchanged hook call', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/app/loading-screen.tsx'), 'utf8');
  assert.match(source, /useLocationWarmup\(true\)/);
});
