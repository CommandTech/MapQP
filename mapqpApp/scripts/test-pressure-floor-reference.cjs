const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { stablePressure, estimateFloorFromPressure } = loadIndoor('pressure-floor-reference');
const now = 10000;
const profile = { buildingId: 'hall', mappingRevision: 'r1', floors: [
  { floorId: '1', relativePressureHpa: 0 }, { floorId: '2', relativePressureHpa: 0.5 }, { floorId: '3', relativePressureHpa: 1 },
] };
const reference = { buildingId: 'hall', revision: 'r1', floorId: '1', pressure: 1000, at: 1000 };
const samples = (values) => values.map((pressure, i) => ({ pressure, at: 3000 + i * 1000 }));

test('stable pressure requires enough recent, consistent readings', () => {
  assert.equal(stablePressure(samples([1000, 1000, 1000, 1000, 1000, 1000, 1000]), now), 1000);
  assert.equal(stablePressure(samples([1000, 1000, 1000]), now), undefined);
  assert.equal(stablePressure(samples([1000, 1000, 1000, 1000.2, 1000, 1000, 1000]), now), undefined);
});
test('floor estimate requires a matching, recent reference and an unambiguous pressure match', () => {
  assert.equal(estimateFloorFromPressure(profile, reference, 1000 * Math.exp(-0.5 / 1000), now), '2');
  assert.equal(estimateFloorFromPressure(profile, undefined, 999.5, now), undefined);
  assert.equal(estimateFloorFromPressure(profile, { ...reference, revision: 'old' }, 999.5, now), undefined);
  assert.equal(estimateFloorFromPressure(profile, reference, 999.5, reference.at + 900001), undefined);
  assert.equal(estimateFloorFromPressure(profile, reference, 1000 * Math.exp(-0.25 / 1000), now), undefined);
});

test('pressure reference listens in standalone builds and anchors when nearby readings settle', async () => {
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/hooks/use-pressure-floor-reference.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  async function mount(platform) {
    let listener, stateChange, now = 10000, removed = 0;
    const effects = [], exports = {};
    const appState = { currentState: 'active', addEventListener: (_, fn) => { stateChange = fn; return { remove() {} }; } };
    const modules = {
      react: { useCallback: fn => fn, useEffect: fn => effects.push(fn), useRef: current => ({ current }),
        useState: initial => [initial, () => {}] },
      'react-native': { AppState: appState, Platform: { OS: platform } },
      'expo-sensors': { Barometer: { isAvailableAsync: async () => true, setUpdateInterval() {},
        addListener: fn => { listener = fn; return { remove() { removed++; listener = undefined; } }; } } },
      '../indoor/pressure-floor-reference': loadIndoor('pressure-floor-reference'),
    };
    vm.runInNewContext(js, { exports, require: name => modules[name], Date: { now: () => now } });
    const hook = exports.usePressureFloorReference(true), cleanup = effects[0]();
    await new Promise(resolve => setImmediate(resolve));
    return { hook, feed(pressure = 1000) { listener?.({ pressure }); now += 1000; },
      advance(ms) { now += ms; }, listening: () => !!listener,
      background() { appState.currentState = 'background'; stateChange('background'); },
      cleanup, removed: () => removed };
  }
  for (const platform of ['android', 'ios']) {
    const session = await mount(platform);
    assert.ok(session.listening(), `${platform} should subscribe without an Expo Go restriction`);
    session.hook.confirmFloor(profile, '1');
    for (let i = 0; i < 8; i++) session.feed();
    assert.equal(session.hook.estimateFloor(profile), '1');
    const entrance = session.hook.getReference(profile);
    assert.equal(entrance.floorId, '1');
    assert.equal(entrance.pressure, 1000);
    assert.equal(session.hook.getReference({ ...profile, buildingId: 'other' }), undefined);
    assert.equal(session.hook.getReference({ ...profile, mappingRevision: 'old' }), undefined);
    assert.equal(session.hook.getReference(profile)?.floorId, '1');
    assert.equal(session.hook.getReference({ ...profile, mappingRevision: 'other' }), undefined);
    for (let i = 0; i < 10; i++) session.feed(1000 * Math.exp(-.5 / 1000));
    assert.equal(session.hook.estimateFloor(profile), '2');
    session.background();
    assert.equal(session.hook.estimateFloor(profile), undefined);
    assert.equal(session.hook.getReference(profile), undefined);
    session.cleanup();
    assert.equal(session.removed(), 1);
  }
  const web = await mount('web');
  assert.equal(web.listening(), false);
  web.cleanup();
  const expired = await mount('android');
  expired.hook.confirmFloor(profile, '1');
  expired.advance(13000);
  for (let i = 0; i < 8; i++) expired.feed();
  assert.equal(expired.hook.estimateFloor(profile), undefined);
  expired.cleanup();
  const noEntranceReading = await mount('android');
  noEntranceReading.hook.confirmFloor(profile, '1');
  noEntranceReading.advance(3000);
  for (let i = 0; i < 8; i++) noEntranceReading.feed();
  assert.equal(noEntranceReading.hook.estimateFloor(profile), undefined);
  noEntranceReading.cleanup();
  const replaced = await mount('android');
  replaced.hook.confirmFloor(profile, '1');
  replaced.hook.confirmFloor(profile, '2');
  for (let i = 0; i < 8; i++) replaced.feed();
  assert.equal(replaced.hook.estimateFloor(profile), '2');
  replaced.cleanup();
});
