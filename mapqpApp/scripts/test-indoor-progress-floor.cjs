const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = ts.createSourceFile('map-logic.ts', fs.readFileSync('src/utils/map-logic.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'routeProgressRange');
assert.ok(declaration);
const context = {};
vm.runInNewContext(ts.transpileModule(`${declaration.getText(source)}; globalThis.range = routeProgressRange;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText, context);
const range = (route, floor) => JSON.parse(JSON.stringify(context.range(route, floor)));

test('overlapping coordinates cannot advance progress to another floor', () => {
  const route = { geometry: Array.from({ length: 8 }, () => [42, -71]), indoor: {
    entryPointIndex: 2, entryFloorId: 'floor-1', destinationFloorId: 'floor-4',
    floorChanges: [{ pointIndex: 3, floorId: 'floor-4' }],
  } };
  assert.deepEqual(range(route), { start: 0, end: 2 });
  assert.deepEqual(range(route, 'floor-1'), { start: 2, end: 3 });
  assert.deepEqual(range(route, 'floor-4'), { start: 3, end: 7 });
  assert.deepEqual(range(route, 'floor-5'), { start: 2, end: 2 });
  route.indoor.startFloorId = 'floor-5';
  assert.deepEqual(range(route, 'floor-5'), { start: 2, end: 3 });
});

test('pressure offsets match the combined floor averages in the CSV', () => {
  const averages = [1003.504864360, 1002.982027530, 1002.551660964, 1002.048121182, 1001.385585837];
  const profile = JSON.parse(fs.readFileSync('src/data/unity-hall-route-points.json', 'utf8')).pressureProfile.floors;
  assert.equal(averages.length, 5);
  profile.forEach((floor, index) => assert.ok(Math.abs(floor.relativePressureHpa - (averages[0] - averages[index])) < 1e-8));
});
