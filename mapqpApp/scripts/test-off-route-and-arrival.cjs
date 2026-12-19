const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const file = fs.readFileSync(path.join(__dirname, '../src/utils/map-logic.ts'), 'utf8');
const source = ts.createSourceFile('map-logic.ts', file, ts.ScriptTarget.Latest, true);
const names = ['deg2rad', 'getDistanceFromLatLonInMeters', 'getClosestPointOnSegment',
  'snapToRouteGeometry', 'isUserOffRoute', 'isAtIndoorRoom'];
const functions = names.map(name => {
  const node = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(node, `Missing ${name}`);
  return node.getText(source);
});
const constants = ['BASE_MAX_SAMPLE_AGE_MS', 'OFF_ROUTE_THRESHOLD_METERS'].map(name => {
  const node = source.statements.find(statement => ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(declaration => declaration.name.getText(source) === name));
  assert.ok(node, `Missing ${name}`);
  return node.getText(source);
});
const context = { exports: {} };
vm.runInNewContext(ts.transpileModule(`${constants.join('\n')}\n${functions.join('\n')}\nObject.assign(globalThis, { snapToRouteGeometry, isUserOffRoute, isAtIndoorRoom });`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText, context);

const degree = 1 / 111195;
const line = [[0, 0], [0, 100 * degree]];

test('snap only within three meters and measure off-route distance from the whole segment', () => {
  const near = context.snapToRouteGeometry(2 * degree, 50 * degree, line);
  const farther = context.snapToRouteGeometry(4 * degree, 50 * degree, line);
  assert.ok(Math.abs(near.lat) < 1e-12);
  assert.equal(farther.lat, 4 * degree);
  assert.equal(context.isUserOffRoute(0, 50 * degree, line, 2), false, 'the midpoint is on the route');
  assert.equal(context.isUserOffRoute(6 * degree, 50 * degree, line, 2), false);
  assert.equal(context.isUserOffRoute(8 * degree, 50 * degree, line, 2), true);
  assert.equal(context.isUserOffRoute(8 * degree, 50 * degree, line, 10), false);
  assert.equal(context.isUserOffRoute(11 * degree, 50 * degree, line, 14), false);
  assert.equal(context.isUserOffRoute(16 * degree, 50 * degree, line, 40), true);
  assert.equal(context.isUserOffRoute(11 * degree, 0, [line[0]], 2), true);
});

test('indoor arrival requires a fresh unsnapped location near the room and its floor', () => {
  const route = { indoor: { destinationFloorId: 'floor-4' }, destination: { latitude: 0, longitude: 0 } };
  const fix = { latitude: 0, longitude: 0, timestamp: 100000 };
  assert.equal(context.isAtIndoorRoom(route, fix, 'floor-4', 100000), true);
  assert.equal(context.isAtIndoorRoom(route, fix, 'floor-3', 100000), false);
  assert.equal(context.isAtIndoorRoom(route, fix, undefined, 100000), false);
  assert.equal(context.isAtIndoorRoom(route, { ...fix, latitude: 6 * degree }, 'floor-4', 100000), false);
  assert.equal(context.isAtIndoorRoom(route, fix, 'floor-4', 120001), false);
  assert.equal(context.isAtIndoorRoom(route, null, 'floor-4', 100000), false);
});
