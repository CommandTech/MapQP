const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const file = path.join(__dirname, '../src/components/location-map.tsx');
const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let floorEffect;
let floorDependencies;
function findFloorEffect(node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' &&
      node.arguments[0]?.getText(source).includes('Barometer.isAvailableAsync')) {
    floorEffect = node.arguments[0].getText(source);
    floorDependencies = node.arguments[1].getText(source);
  }
  ts.forEachChild(node, findFloorEffect);
}
findFloorEffect(source);
assert.ok(floorEffect, 'indoor floor detection effect exists');
const effectCode = ts.transpileModule(`const startFloorDetection = ${floorEffect}; startFloorDetection();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

async function startDetector(profile, startFloorId, options = {}) {
  let listener;
  let interval;
  let timestamp = 0;
  let removed = false;
  const floorChanges = [];
  const injectedScripts = [];
  const manualFloorStatus = [];
  const context = {
    route: { indoor: {
      buildingId: 'building', buildingName: 'Building', roomId: 'room', entryFloorId: profile ? 'floor-1' : 'one', startFloorId,
      requiresEntry: options.requiresEntry, entryPoint: options.entryPoint,
      remoteFloorId: options.remote ? (startFloorId ?? 'floor-1') : undefined,
      floors: profile ? (options.remote ? [{ id: startFloorId ?? 'floor-1' }] : profile.map(({ floorId }) => ({ id: floorId }))) : [{ id: 'one' }, { id: 'two' }],
      pressureProfile: { floors: profile ?? [
        { floorId: 'one', relativePressureHpa: 0 },
        { floorId: 'two', relativePressureHpa: 0.5 },
      ] },
    } },
    indoorNavigationActiveRef: { current: options.active ?? true },
    setActiveIndoorFloor() {},
    setNeedsManualFloor(value) { manualFloorStatus.push(value); },
    indoorFloorRef: { current: startFloorId ?? (profile ? 'floor-1' : 'one') },
    indoorPresenceSession: 0,
    indoorPositionCallbackRef: { current: (_, floorId) => floorChanges.push(floorId) },
    currentPositionRef: { current: { latitude: 0, longitude: 0 } },
    indoorPreferencesRef: { current: {} },
    webViewRef: { current: { injectJavaScript(script) { injectedScripts.push(script); } } },
    getIndoorFloorRouteGeometry: () => ({}),
    getDistanceFromLatLonInMeters: (lat1, lng1, lat2, lng2) => Math.hypot(lat1 - lat2, lng1 - lng2) * 111195,
    Barometer: {
      isAvailableAsync: async () => options.available ?? true,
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
    injectedScripts,
    manualFloorStatus,
    sample(pressure, elapsed = 0.2) { timestamp += elapsed; listener({ pressure, timestamp }); },
    get time() { return timestamp; },
    activate() { context.indoorNavigationActiveRef.current = true; },
    position(latitude, longitude) { context.currentPositionRef.current = { latitude, longitude }; },
    rerouteFrom(floorId) {
      const previous = vm.runInNewContext(floorDependencies, context);
      context.route.indoor.startFloorId = floorId;
      const next = vm.runInNewContext(floorDependencies, context);
      if (previous.some((value, index) => value !== next[index])) {
        cleanup();
        throw new Error('rerouting restarted floor detection');
      }
    },
    cleanup,
    wasRemoved: () => removed,
  };
}

test('remote routing detects the next floor without loading its plan first', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile, 'floor-1', { remote: true });
  for (let i = 0; i < 20; i++) detector.sample(1000);
  for (let i = 0; i < 15; i++) detector.sample(1000 - profile.find(item => item.floorId === 'floor-4').relativePressureHpa);
  assert.deepEqual(detector.floorChanges, ['floor-4']);
  assert.ok(detector.injectedScripts.some(script => script.includes('setIndoorFloor("floor-4")')));
  detector.cleanup();
});

test('remote routing offers manual floor selection when the barometer is unavailable', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile, 'floor-1', { remote: true, available: false });
  assert.equal(detector.manualFloorStatus.at(-1), true);
  detector.cleanup();
});

test('rejects fluctuating readings and accepts a sustained floor change', async () => {
  const detector = await startDetector();
  assert.equal(detector.interval, 100);
  for (let i = 0; i < 12; i++) detector.sample(1000);
  // A one-sample pressure spike must not change floors.
  detector.sample(999.5);
  detector.sample(1000);
  assert.deepEqual(detector.floorChanges, []);
  for (let i = 0; i < 12; i++) detector.sample(1000);
  for (let i = 0; i < 40; i++) detector.sample(i % 2 ? 1000 : 999.5);
  assert.deepEqual(detector.floorChanges, []);
  for (let i = 0; i < 6; i++) detector.sample(999.5);
  assert.deepEqual(detector.floorChanges, []);
  detector.sample(999.5);
  assert.deepEqual(detector.floorChanges, ['two']);
  detector.cleanup();
  assert.equal(detector.wasRemoved(), true);
});

test('recorded floor samples detect travel from any known starting floor', async () => {
  const recordings = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-samples.json'), 'utf8'));
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const failures = [];
  for (const [start, initialSamples] of Object.entries(recordings)) {
    const startFloor = Number(start.match(/UH(\d)/)[1]);
    for (const [destination, samples] of Object.entries(recordings)) {
      const floor = Number(destination.match(/UH(\d)/)[1]);
      const detector = await startDetector(profile, `floor-${startFloor}`);
      for (const sample of initialSamples) detector.sample(sample);
      for (const sample of samples) detector.sample(sample);
      const expected = floor === startFloor ? [] : [`floor-${floor}`];
      if (JSON.stringify(detector.floorChanges) !== JSON.stringify(expected)) failures.push(`${start} to ${destination}: ${detector.floorChanges}`);
      detector.cleanup();
    }
  }
  assert.deepEqual(failures, []);
});

test('slow floor changes and reroutes retain calibration in both directions', async () => {
  const detector = await startDetector();
  for (let i = 0; i < 25; i++) detector.sample(1000);
  for (let i = 1; i <= 40; i++) detector.sample(1000 - i * 0.5 / 40);
  for (let i = 0; i < 30; i++) detector.sample(999.5);
  assert.deepEqual(detector.floorChanges, ['two']);
  detector.rerouteFrom('two');
  for (let i = 1; i <= 40; i++) detector.sample(999.5 + i * 0.5 / 40);
  for (let i = 0; i < 30; i++) detector.sample(1000);
  assert.deepEqual(detector.floorChanges, ['two', 'one']);
  detector.cleanup();
});

test('recorded Unity Hall pressure samples distinguish floors from either first-floor baseline', async () => {
  const recordings = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-samples.json'), 'utf8'));
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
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
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile);
  for (let i = 0; i < 20; i++) detector.sample(1000);
  const ambiguous = 1000 - (profile[1].relativePressureHpa + profile[2].relativePressureHpa) / 2;
  for (let i = 0; i < 50; i++) detector.sample(ambiguous);
  assert.deepEqual(detector.floorChanges, []);
  detector.cleanup();
});

test('recorded floor ranges constrain otherwise unambiguous pressure readings', async () => {
  const floor = (floorId, relativePressureHpa, lowDeltaHpa, highDeltaHpa) => ({
    floorId, relativePressureHpa, lowDeltaHpa, highDeltaHpa, varianceHpa2: 0.0001,
    windowRangeP95Hpa: 0.08, windowVarianceP95Hpa2: 0.0004,
  });
  for (const [low, expected] of [[-0.04, []], [-0.22, ['two']]]) {
    const detector = await startDetector([floor('floor-1', 0, -0.04, 0.04), floor('two', 0.5, low, 0.04)]);
    for (let i = 0; i < 25; i++) detector.sample(1000);
    for (let i = 0; i < 30; i++) detector.sample(999.3);
    assert.deepEqual(detector.floorChanges, expected);
    detector.cleanup();
  }
});

test('per-floor window variance rejects unstable readings and accepts recorded levels of noise', async () => {
  const floor = (floorId, relativePressureHpa, windowVarianceP95Hpa2) => ({
    floorId, relativePressureHpa, lowDeltaHpa: -0.1, highDeltaHpa: 0.1, varianceHpa2: 0.001,
    windowRangeP95Hpa: 0.15, windowVarianceP95Hpa2,
  });
  for (const [variance, expected] of [[0.0001, []], [0.002, ['two']]]) {
    const detector = await startDetector([floor('floor-1', 0, 0.0001), floor('two', 0.5, variance)]);
    for (let i = 0; i < 25; i++) detector.sample(1000);
    for (let i = 0; i < 80; i++) detector.sample(999.5 + (i % 2 ? 0.06 : -0.06));
    assert.deepEqual(detector.floorChanges, expected);
    detector.cleanup();
  }
});

test('a weather or device pressure offset does not change recorded floor detection', async () => {
  const recordings = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-samples.json'), 'utf8'));
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile);
  for (const sample of recordings.PressureUH1E) detector.sample(sample + 37);
  for (const sample of recordings.PressureUH4S) detector.sample(sample + 37);
  assert.deepEqual(detector.floorChanges, ['floor-4']);
  detector.cleanup();
});

test('an elevator can reach floor five when its stable pressure differs modestly from the recorded mean', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile);
  for (let i = 0; i < 20; i++) detector.sample(1000);
  for (let i = 1; i <= 12; i++) detector.sample(1000 - 1.88 * i / 12);
  for (let i = 0; i < 30; i++) detector.sample(998.12);
  assert.deepEqual(detector.floorChanges, ['floor-5']);
  assert.match(detector.injectedScripts.at(-1), /setIndoorFloor\("floor-5"/);
  detector.cleanup();
});

test('a settled fifth-floor reading changes the floor within 1.5 seconds at 200 ms intervals', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile);
  for (let i = 0; i < 10; i++) detector.sample(1000);
  for (let i = 1; i <= 12; i++) detector.sample(1000 - 1.88 * i / 12);
  assert.deepEqual(detector.floorChanges, []);
  const settledAt = detector.time;
  while (!detector.floorChanges.length && detector.time - settledAt < 2) detector.sample(998.12);
  assert.deepEqual(detector.floorChanges, ['floor-5']);
  assert.ok(detector.time - settledAt <= 1.5, `floor switch took ${detector.time - settledAt} seconds`);
  detector.cleanup();
});

test('fast bursts still require a sustained candidate and a sensor gap clears stale samples', async () => {
  const detector = await startDetector();
  for (let i = 0; i < 10; i++) detector.sample(1000);
  for (let i = 0; i < 15; i++) detector.sample(999.5, 0.01);
  assert.deepEqual(detector.floorChanges, [], 'a short burst must not confirm the floor');
  detector.sample(999.5, 3);
  for (let i = 0; i < 4; i++) detector.sample(999.5, 0.2);
  assert.deepEqual(detector.floorChanges, [], 'pre-gap readings must not confirm the floor');
  for (let i = 0; i < 3; i++) detector.sample(999.5, 0.2);
  assert.deepEqual(detector.floorChanges, ['two']);
  detector.cleanup();
});

test('an outdoor route calibrates near the entrance, not while far away', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile, 'floor-1', { active: false, entryPoint: { latitude: 0, longitude: 0 } });
  detector.position(0.001, 0);
  for (let i = 0; i < 20; i++) detector.sample(1000);
  detector.position(0, 0);
  for (let i = 0; i < 20; i++) detector.sample(995);
  detector.activate();
  for (let i = 0; i < 30; i++) detector.sample(995 - profile[4].relativePressureHpa);
  assert.deepEqual(detector.floorChanges, ['floor-5']);
  detector.cleanup();
});

test('a known indoor start is calibrated before the map overlay activates', async () => {
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/unity-pressure-profile.json'), 'utf8')).pressureProfile.floors;
  const detector = await startDetector(profile, 'floor-1', { active: false, requiresEntry: false });
  for (let i = 0; i < 20; i++) detector.sample(1000);
  detector.activate();
  for (let i = 1; i <= 12; i++) detector.sample(1000 - profile[4].relativePressureHpa * i / 12);
  for (let i = 0; i < 30; i++) detector.sample(1000 - profile[4].relativePressureHpa);
  assert.deepEqual(detector.floorChanges, ['floor-5']);
  detector.cleanup();
});
