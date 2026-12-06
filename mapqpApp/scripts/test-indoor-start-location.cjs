const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { indoorStartCandidates, nearbyEntranceId, nearbyEntranceOrigin, possiblyNearEntrance } = loadIndoor('indoor-start-location');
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
test('a ten-second-old GPS reading cannot select a corridor or doorway', () => {
  const building = { ...pkg, entrances: [{ id: 'entry', node: '1a' }] };
  assert.equal(indoorStartCandidates(building, fix(10, 10), 10999).length, 2);
  assert.equal(indoorStartCandidates(building, fix(10, 10), 11000).length, 0);
  assert.equal(nearbyEntranceId(building, fix(4, 10), 10999), 'entry');
  assert.equal(nearbyEntranceId(building, fix(4, 10), 11000), undefined);
  assert.ok(nearbyEntranceOrigin(building, fix(4, 10), 10999));
  assert.equal(nearbyEntranceOrigin(building, fix(4, 10), 11000), undefined);
  assert.equal(possiblyNearEntrance(building, fix(4, 10), 10999), true);
  assert.equal(possiblyNearEntrance(building, fix(4, 10), 11000), false);
  assert.equal(indoorStartCandidates(building, { ...fix(10, 10), timestamp: NaN }, 1000).length, 0);
});
test('restricted corridors are not used as indoor origins', () => {
  assert.equal(indoorStartCandidates({ ...pkg, edges: pkg.edges.map(edge => ({ ...edge, access: 'restricted' })) }, fix(10, 10), 1000).length, 0);
});
test('a fresh precise fix near one mapped entrance identifies its floor', () => {
  const building = { ...pkg, entrances: [{ id: 'entry', node: '1a' }] };
  const origin = nearbyEntranceOrigin(building, fix(4, 10), 1000);
  assert.deepEqual({ ...origin }, { kind: 'node', buildingId: 'building', revision: '1', floorId: '1', nodeId: '1a' });
  assert.equal(nearbyEntranceOrigin(building, fix(10, 10), 1000), undefined);
  assert.equal(nearbyEntranceOrigin(building, fix(4, 10, 8), 1000), undefined);
  assert.equal(nearbyEntranceOrigin(building, fix(4, 10), 40000), undefined);
});
test('overlapping mapped entrances never imply a floor', () => {
  const building = { ...pkg, entrances: [{ id: 'entry-1', node: '1a' }, { id: 'entry-2', node: '2a' }] };
  assert.equal(nearbyEntranceOrigin(building, fix(4, 10), 1000), undefined);
  assert.equal(nearbyEntranceId(building, fix(4, 10), 1000), undefined);
});
test('the actual nearby mapped entrance can differ from the route target', () => {
  const building = { ...pkg, entrances: [{ id: 'west', node: '1a' }, { id: 'east', node: '2b' }] };
  assert.equal(nearbyEntranceId(building, fix(4, 10, 8), 1000), 'west');
  assert.equal(nearbyEntranceId(building, fix(16, 10, 8), 1000), 'east');
  assert.equal(nearbyEntranceId(building, fix(10, 10, 8), 1000), undefined);
  assert.equal(nearbyEntranceId(building, fix(4, 10, 21), 1000), undefined);
  assert.equal(nearbyEntranceId(building, fix(4, 10), 20000), undefined);
});
test('an uncertain fix near an entrance remains on the outdoor approach', () => {
  const building = { ...pkg, entrances: [{ id: 'entry', node: '1a' }] };
  assert.equal(nearbyEntranceOrigin(building, fix(10, 10, 8), 1000), undefined);
  assert.equal(possiblyNearEntrance(building, fix(10, 10, 8), 1000), true);
  assert.equal(possiblyNearEntrance(building, fix(19, 10, 3), 1000), false);
  assert.equal(possiblyNearEntrance(building, fix(10, 10, 8), 40000), false);
});
