const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const compiled = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,
  '../src/utils/background-guidance.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, { exports: compiled });
const guidance = compiled.getBackgroundGuidance;
const route = {
  geometry: [[42, -71], [42.001, -71], [42.001, -70.999]],
  steps: [{ instruction: 'Turn right', pointIndex: 1 }, { instruction: 'Arrive at destination', pointIndex: 2 }],
  destination: 'Library', units: 'metric', expiresAt: Date.now() + 10000,
};
test('announces approaching and immediate turns, then advances beyond the turn', () => {
  assert.match(guidance(route, 42.0008, -71).key, /1:near/);
  assert.match(guidance(route, 42.00096, -71).body, /Turn right now/);
  assert.match(guidance(route, 42.001, -70.9997).key, /2:/);
});
test('does not declare arrival when passing a different part of the route', () => {
  assert.equal(guidance(route, 42.0005, -71).arrived, false);
  assert.equal(guidance(route, 42.001, -70.999).arrived, true);
});
test('off-route guidance indicates automatic recalculation instead of asking to reopen', () => {
  const result = guidance(route, 42.005, -71);
  assert.equal(result.key, 'off-route');
  assert.match(result.body, /Recalculating/);
  assert.doesNotMatch(result.body, /Open mapQP/);
});
test('imperial directions use feet', () => {
  assert.match(guidance({ ...route, units: 'imperial' }, 42.0005, -71).body, /ft/);
});

test('progress advances by distance along the route, and arrival completes it', () => {
  const start = guidance(route, 42, -71);
  const middle = guidance(route, 42.0005, -71);
  const finish = guidance(route, 42.001, -70.999);
  assert.equal(start.progress, 0);
  assert.ok(middle.progress > start.progress && middle.progress < finish.progress);
  assert.equal(finish.progress, 100);
  assert.equal(finish.maneuver, 'arrive');
});

test('left and U-turn instructions select the corresponding arrow', () => {
  for (const [instruction, maneuver] of [['Turn left', 'left'], ['Turn around', 'uturn']]) {
    assert.equal(guidance({ ...route, steps: [{ instruction, pointIndex: 1 }] }, 42.0005, -71).maneuver, maneuver);
  }
});

test('hybrid guidance keeps the entrance step when an indoor floor overlaps the outdoor leg', () => {
  const hybrid = {
    ...route,
    geometry: [[42, -71], [42.001, -71], [42.001, -70.999], [42.0005, -71]],
    steps: [{ instruction: 'Enter Unity Hall', pointIndex: 1 },
      { instruction: 'Turn right', pointIndex: 2 }, { instruction: 'Arrive at destination', pointIndex: 3 }],
    indoor: { entryPointIndex: 1, buildingName: 'Unity Hall', entryFloorId: '1', destinationFloorId: '2' },
  };
  const beforeEntry = guidance(hybrid, 42.0005, -71);
  assert.equal(beforeEntry.arrived, false);
  assert.match(beforeEntry.body, /Enter Unity Hall/);
  assert.match(guidance(hybrid, 42.0009, -71).body, /Enter Unity Hall/);
  assert.match(guidance(hybrid, 42.00095, -71).body, /Turn right/);
  const inside = guidance({ ...hybrid, indoorEntryReached: true }, 42.001, -70.9995);
  assert.match(inside.body, /Turn right/);
  const nearRoom = guidance({ ...hybrid, indoorEntryReached: true }, 42.0005, -71);
  assert.equal(nearRoom.arrived, false);
  assert.match(nearRoom.body, /check your floor/);
  const sameFloor = guidance({ ...hybrid, indoorEntryReached: true,
    indoor: { ...hybrid.indoor, destinationFloorId: '1' } }, 42.0005, -71);
  assert.equal(sameFloor.arrived, false);
  assert.match(sameFloor.body, /check your floor/);
});

test('hybrid off-route guidance asks the user to reopen the app', () => {
  const hybrid = { ...route, indoor: { entryPointIndex: 1, buildingName: 'Unity Hall', entryFloorId: '1', destinationFloorId: '2' } };
  assert.match(guidance(hybrid, 42.005, -71).body, /Open the app/);
});

test('background indoor guidance never announces arrival or completion without a floor fix', () => {
  const hybrid = { ...route, indoorEntryReached: true,
    indoor: { entryPointIndex: 1, buildingName: 'Unity Hall', entryFloorId: '1', destinationFloorId: '2' } };
  for (const longitude of [-70.999, -70.99915]) {
    const result = guidance(hybrid, 42.001, longitude);
    assert.equal(result.arrived, false);
    assert.notEqual(result.maneuver, 'arrive');
    assert.doesNotMatch(result.body, /arriv/i);
    assert.ok(result.progress < 100);
  }
});
