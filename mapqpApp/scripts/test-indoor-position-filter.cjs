const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Exercise the actual filter and distance calculation without mounting the map.
const file = fs.readFileSync(path.join(__dirname, '../src/utils/map-logic.ts'), 'utf8');
const source = ts.createSourceFile('map-logic.ts', file, ts.ScriptTarget.Latest, true);
const names = ['deg2rad', 'getDistanceFromLatLonInMeters', 'processAdvancedCoordinates'];
const functions = names.map((name) => {
  const node = source.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(node, `Missing ${name}`);
  return node.getText(source);
});
const maxAge = source.statements.find((statement) => ts.isVariableStatement(statement) &&
  statement.declarationList.declarations.some((declaration) => declaration.name.getText(source) === 'BASE_MAX_SAMPLE_AGE_MS'));
assert.ok(maxAge);
const context = { exports: {} };
vm.runInNewContext(ts.transpileModule(`${maxAge.getText(source)}\n${functions.join('\n')}\nglobalThis.filter = processAdvancedCoordinates;`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, context);
const filter = context.filter;
const metersPerDegree = 111195;
const sample = (meters, timestamp) => ({ latitude: 42 + meters / metersPerDegree, longitude: -71, accuracy: 15, timestamp });
const meters = (position) => (position.latitude - 42) * metersPerDegree;

test('initial indoor fixes allow a larger uncertainty radius than outdoor fixes', () => {
  const fix = accuracy => ({ ...sample(0, 0), accuracy });
  assert.equal(filter(fix(21), { current: null }, false), null);
  assert.ok(filter(fix(60), { current: null }, true));
  assert.equal(filter(fix(61), { current: null }, true), null);
  assert.ok(filter(fix(20), { current: null }, false));
});

function walk(interval, indoor) {
  const state = { current: null };
  let result;
  // Let the estimate stabilize before walking six meters in six seconds.
  for (let time = 0; time <= 20000; time += interval) result = filter(sample(0, time), state, indoor);
  for (let elapsed = interval; elapsed <= 6000; elapsed += interval) {
    result = filter(sample(elapsed / 1000, 20000 + elapsed), state, indoor);
  }
  return meters(result);
}

test('indoor filtering follows walking movement at both fast and slower GPS rates', () => {
  const results = [];
  for (const interval of [250, 1000]) {
    const indoor = walk(interval, true);
    const outdoor = walk(interval, false);
    results.push(indoor);
    assert.ok(indoor > 3.5, `${interval} ms indoor result was ${indoor} m`);
    assert.ok(indoor > outdoor, `${interval} ms indoor result should respond faster than outdoor`);
    assert.ok(indoor < 6, 'the smoothed position should not overshoot the fix');
  }
  assert.ok(Math.abs(results[0] - results[1]) < 0.5, 'similar motion should produce similar results across sample rates');
});

test('indoor filtering smooths noisy fixes and rejects a sudden inaccurate jump', () => {
  const state = { current: null };
  for (let time = 0; time <= 20000; time += 250) filter(sample(0, time), state, true);
  let position;
  for (let i = 1; i <= 40; i++) position = filter(sample(i % 2 ? 5 : -5, 20000 + i * 250), state, true);
  assert.ok(Math.abs(meters(position)) < 2, `stationary jitter moved the estimate ${meters(position)} m`);
  const jump = filter(sample(50, 30250), state, true);
  assert.equal(jump.latitude, position.latitude);
  const recovered = filter(sample(0, 30500), state, true);
  assert.ok(Math.abs(meters(recovered)) < 2);
});
