const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

function loadModule(file, requireStub) {
  const source = fs.readFileSync(path.join(__dirname, '../src/utils', file), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText;
  const module = { exports: {}, require: requireStub };
  vm.runInNewContext(code, module);
  return module.exports;
}

const directions = loadModule('navigation-directions.ts');
const data = require('../src/data/unity-hall-route-points.json');
function requireStub(id) {
  if (id === './navigation-directions') return directions;
  throw new Error(`Unexpected import: ${id}`);
}
requireStub.context = (directory) => {
  const context = () => data;
  context.keys = () => directory === '../data' ? ['./unity.json'] : [];
  return context;
};
const routing = loadModule('indoor-routing.ts', requireStub);
const startNode = data.nodes.find(([id]) => id === 'floor-2-stop-a');
const start = { latitude: startNode[1] + 0.000001, longitude: startNode[2] };
const entrance = 'unity-hall-entrance-floor-1';

test('indoor rerouting uses the current floor, position, and updated stair preference', () => {
  const route = (avoidStairs) => routing.getIndoorRoomRouteFromFloor(
    'unity-hall', 'floor-4-room-454', 'floor-2', start, avoidStairs, entrance,
  );
  const stairs = route(false);
  const accessible = route(true);
  assert.match(stairs.indoor.floorChanges[0].instruction, /stairs .*Floor 4/);
  assert.match(accessible.indoor.floorChanges[0].instruction, /elevator .*Floor 4/);
  for (const result of [stairs, accessible]) {
    assert.equal(result.geometry[0][0], start.latitude);
    assert.equal(result.geometry[0][1], start.longitude);
    assert.equal(result.indoor.entryNodeId, entrance);
    assert.equal(result.indoor.entryFloorId, 'floor-1');
    assert.equal(result.indoor.entryPointIndex, 0);
    assert.equal(result.indoor.requiresEntry, false);
    const floor = result.indoor.floorGeometry.find((item) => item.floorId === 'floor-2');
    assert.equal(floor.segments[0][0][0], start.latitude);
    assert.ok(result.indoor.directions.every((step) => step.pointIndex >= 0 && step.pointIndex < result.geometry.length));
    const steps = directions.generateRouteDirections(result.geometry, result.navigationPath, result.indoor);
    assert.ok(steps.every((step) => !step.instruction.includes('Enter the building')));
    assert.equal(steps.at(-1).instruction, 'Arrive at destination');
  }
});

test('an unavailable current floor fails rather than routing from an entrance', () => {
  assert.throws(() => routing.getIndoorRoomRouteFromFloor(
    'unity-hall', 'floor-4-room-454', 'missing-floor', start, false, entrance,
  ), /No indoor route nodes/);
});
