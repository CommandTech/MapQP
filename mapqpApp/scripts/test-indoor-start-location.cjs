const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { indoorStartCandidates } = loadIndoor('indoor-start-location');
const { fromLocal } = loadIndoor('plan-alignment');
const frame = { lat0: 42, lng0: -71 };
const point = (x, y) => fromLocal(frame, { x, y });
const references = [
  { id: 'a', px: [0, 0], ...point(0, 20) },
  { id: 'b', px: [100, 0], ...point(20, 20) },
  { id: 'c', px: [0, 100], ...point(0, 0) },
];
const plan = { widthPx: 100, heightPx: 100, calibration: { referencePoints: references } };
const pkg = { buildingId: 'building', revision: '1', floors: [{ id: '1', plan }, { id: '2', plan }],
  nodes: ['1', '2'].flatMap(floor => [{ id: floor + 'a', floor, ...point(4, 10) }, { id: floor + 'b', floor, ...point(16, 10) }]),
  edges: ['1', '2'].map(floor => ({ from: floor + 'a', to: floor + 'b', kind: 'walk', access: 'public' })) };
const fix = (x, y, accuracy = 3) => ({ latitude: point(x, y).lat, longitude: point(x, y).lng, accuracy, timestamp: 1000 });

test('inside fix yields a corridor origin on each plausible floor', () => {
  const candidates = indoorStartCandidates(pkg, fix(10, 10), 1000);
  assert.deepEqual(candidates.map(candidate => candidate.floorId), ['1', '2']);
  assert.ok(candidates.every(candidate => candidate.kind === 'edge' && Math.abs(candidate.offsetMeters - 6) < 0.01));
});
test('geographic placement supports indoor starts without pixel reference points', () => {
  const placement = { topLeft: point(0, 20), topRight: point(20, 20), bottomLeft: point(0, 0) };
  const placed = { ...plan, placement, calibration: { status: 'preliminary' } };
  const building = { ...pkg, floors: pkg.floors.map(floor => ({ ...floor, plan: placed })) };
  const candidates = indoorStartCandidates(building, fix(10, 10), 1000);
  assert.deepEqual(candidates.map(candidate => candidate.floorId), ['1', '2']);
  assert.ok(candidates.every(candidate => Math.abs(candidate.offsetMeters - 6) < 0.01));
  assert.equal(indoorStartCandidates(building, fix(21, 10), 1000).length, 0);
});
test('outside, stale and inaccurate fixes do not assume indoor position', () => {
  assert.equal(indoorStartCandidates(pkg, fix(21, 10), 1000).length, 0);
  assert.equal(indoorStartCandidates(pkg, fix(10, 10, 30), 1000).length, 0);
  assert.equal(indoorStartCandidates(pkg, fix(10, 10), 40000).length, 0);
});
test('restricted corridors are not used as indoor origins', () => {
  assert.equal(indoorStartCandidates({ ...pkg, edges: pkg.edges.map(edge => ({ ...edge, access: 'restricted' })) }, fix(10, 10), 1000).length, 0);
});
