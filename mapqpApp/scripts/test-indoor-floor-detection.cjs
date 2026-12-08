const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const file = path.join(__dirname, '../src/components/location-map.tsx');
const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let floorEffect;
function findFloorEffect(node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' &&
      node.arguments[0]?.getText(source).includes('Barometer.isAvailableAsync')) {
    floorEffect = node.arguments[0].getText(source);
  }
  ts.forEachChild(node, findFloorEffect);
}
findFloorEffect(source);
assert.ok(floorEffect, 'indoor floor detection effect exists');
const effectCode = ts.transpileModule(`const startFloorDetection = ${floorEffect}; startFloorDetection();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

async function startDetector(profile) {
  let listener;
  let interval;
  let removed = false;
  const floorChanges = [];
  const context = {
    route: { indoor: {
      buildingId: 'building', buildingName: 'Building', roomId: 'room', entryFloorId: profile ? 'floor-1' : 'one',
      floors: profile ? profile.map(({ floorId }) => ({ id: floorId })) : [{ id: 'one' }, { id: 'two' }],
      pressureProfile: { floors: profile ?? [
        { floorId: 'one', relativePressureHpa: 0 },
        { floorId: 'two', relativePressureHpa: 0.5 },
      ] },
    } },
    indoorNavigationActiveRef: { current: true },
    indoorFloorRef: { current: 'one' },
    indoorPositionCallbackRef: { current: (_, floorId) => floorChanges.push(floorId) },
    currentPositionRef: { current: { latitude: 0, longitude: 0 } },
    indoorPreferencesRef: { current: {} },
    webViewRef: { current: { injectJavaScript() {} } },
    getIndoorFloorRouteGeometry: () => ({}),
    Barometer: {
      isAvailableAsync: async () => true,
      setUpdateInterval(value) { interval = value; },
      addListener(callback) {
        listener = callback;
        return { remove() { removed = true; } };
      },
    },
    console,
  };
  const cleanup = vm.runInNewContext(effectCode, context);
  await Promise.resolve();
  return {
    interval,
    floorChanges,
    sample(pressure) { listener({ pressure }); },
    cleanup,
    wasRemoved: () => removed,
  };
}

test('rejects fluctuating readings and accepts a sustained floor change', async () => {
  const detector = await startDetector();
  assert.equal(detector.interval, 500);
  for (let i = 0; i < 12; i++) detector.sample(1000);
  // A one-sample pressure spike must not change floors.
  detector.sample(999.5);
  detector.sample(1000);
  assert.deepEqual(detector.floorChanges, []);
  for (let i = 0; i < 12; i++) detector.sample(1000);
  for (let i = 0; i < 40; i++) detector.sample(i % 2 ? 1000 : 999.5);
  assert.deepEqual(detector.floorChanges, []);
  for (let i = 0; i < 19; i++) detector.sample(999.5);
  assert.deepEqual(detector.floorChanges, []);
  detector.sample(999.5);
  assert.deepEqual(detector.floorChanges, ['two']);
  detector.cleanup();
  assert.equal(detector.wasRemoved(), true);
});

test('recorded Unity Hall pressure samples distinguish floors from either first-floor baseline', async () => {
  const recordings = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-samples.json'), 'utf8'));
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/unity-hall-route-points.json'), 'utf8')).pressureProfile.floors;
  for (const entrance of ['PressureUH1E', 'PressureUH1S']) {
    for (const [name, samples] of Object.entries(recordings)) {
      const floor = Number(name.match(/UH(\d)/)[1]);
      const detector = await startDetector(profile);
      for (const sample of recordings[entrance]) detector.sample(sample);
      for (const sample of samples) detector.sample(sample);
      assert.ok(detector.floorChanges.every((id) => id === `floor-${floor}`), `${entrance} to ${name}: ${detector.floorChanges}`);
      if (floor === 1) assert.deepEqual(detector.floorChanges, [], `${entrance} to ${name} remains on floor 1`);
      else assert.deepEqual(detector.floorChanges, [`floor-${floor}`], `${entrance} to ${name} detects the recorded floor`);
      detector.cleanup();
    }
  }
});

test('a stable pressure between calibrated floors does not switch floors', async () => {
  const detector = await startDetector();
  for (let i = 0; i < 20; i++) detector.sample(1000);
  for (let i = 0; i < 50; i++) detector.sample(999.75);
  assert.deepEqual(detector.floorChanges, []);
  detector.cleanup();
});

test('a reading between two upper floors is not mistaken for either one', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/unity-hall-route-points.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile);
  for (let i = 0; i < 20; i++) detector.sample(1000);
  const ambiguous = 1000 - (profile[1].relativePressureHpa + profile[2].relativePressureHpa) / 2;
  for (let i = 0; i < 50; i++) detector.sample(ambiguous);
  assert.deepEqual(detector.floorChanges, []);
  detector.cleanup();
});
