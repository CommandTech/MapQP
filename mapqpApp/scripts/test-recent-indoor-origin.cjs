const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const { rememberIndoorOrigin, getRecentIndoorOrigin, clearRecentIndoorOrigin, hasRecentIndoorContext,
  recordTrackedIndoorOrigin } = loadIndoor('recent-indoor-origin');
const { initialPosition } = loadIndoor('indoor-positioning');
const { fromLocal } = loadIndoor('plan-alignment');

const point = { lat: 42, lng: -71 };
const origin = { kind: 'node', buildingId: 'unity', revision: 'r1', floorId: '2', nodeId: 'hallway' };
const pkg = { buildingId: 'unity', revision: 'r1', floors: [{ id: '1' }, { id: '2' }],
  nodes: [{ id: 'hallway', floor: '2', ...point }], edges: [] };
const fix = (latitude, longitude, accuracy = 4, at = 1000) =>
  ({ latitude, longitude, accuracy, timestamp: at, receivedAt: at });

afterEach(() => clearRecentIndoorOrigin());

test('a recently remembered indoor position can start another route without a GPS fix', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.deepEqual(getRecentIndoorOrigin(pkg, undefined, '2', 5000), { ...origin, uncertaintyMeters: 5 });
});

test('the retained indoor position expires and cannot be reused after clearing', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '2', 62000), undefined);
  clearRecentIndoorOrigin();
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '2', 2000), undefined);
});

test('a position from another building, map revision or floor is never reused', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.equal(getRecentIndoorOrigin({ ...pkg, buildingId: 'other' }, undefined, '2', 2000), undefined);
  assert.equal(getRecentIndoorOrigin({ ...pkg, revision: 'r2' }, undefined, '2', 2000), undefined);
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '1', 2000), undefined);
});

test('a fresh accurate fix far from the remembered position rejects an indoor restart', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.equal(getRecentIndoorOrigin(pkg, fix(42.01, -71, 4, 2000), '2', 2000), undefined);
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '2', 2000), undefined, 'outside fix invalidates the retained origin');
});

test('a nearby fix does not discard the estimated indoor position', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.deepEqual(getRecentIndoorOrigin(pkg, fix(42.00001, -71, 4, 2000), '2', 2000),
    { ...origin, uncertaintyMeters: 3.5 });
});

test('a stale or imprecise GPS fix does not override the indoor estimate', () => {
  rememberIndoorOrigin(origin, point, 1000);
  assert.ok(getRecentIndoorOrigin(pkg, fix(42.01, -71, 40, 2000), '2', 2000));
  assert.ok(getRecentIndoorOrigin(pkg, fix(42.01, -71, 4, 1000), '2', 17001));
});
test('a delayed GPS reading cannot invalidate an indoor position after ten seconds', () => {
  rememberIndoorOrigin(origin, point, 1000);
  const delayed = { ...fix(42.01, -71, 4, 1000), receivedAt: 10999 };
  assert.ok(getRecentIndoorOrigin(pkg, delayed, '2', 11000));
});

test('the stationary entrance anchor is retained before a unique walking direction is known', () => {
  const graph = { floorId: '2', nodes: new Map([['hallway', pkg.nodes[0]]]), arcs: new Map() };
  const state = { ...initialPosition(), anchor: { nodeId: 'hallway' }, needsAnchor: false, uncertaintyMeters: 2 };
  recordTrackedIndoorOrigin(pkg, graph, state, 'active', 1000);
  assert.deepEqual(getRecentIndoorOrigin(pkg, undefined, '2', 1000), { ...origin, uncertaintyMeters: 2 });
});

test('a unique reverse tracker candidate is stored at the original edge offset', () => {
  const graph = { floorId: '2', nodes: new Map(), arcs: new Map([['4:r', { meters: 10 }]]) };
  const state = { ...initialPosition(), status: 'estimated', needsAnchor: false, uncertaintyMeters: 4,
    candidates: [{ arcId: '4:r', offset: 3 }], estimate: { floorId: '2', point } };
  recordTrackedIndoorOrigin(pkg, graph, state, 'active', 1000);
  assert.deepEqual(getRecentIndoorOrigin(pkg, undefined, '2', 1000), { kind: 'edge', buildingId: 'unity',
    revision: 'r1', floorId: '2', edgeIndex: 4, offsetMeters: 7, uncertaintyMeters: 4, direction: undefined });
});

test('ambiguous motion forgets the old point while retaining short-lived building context', () => {
  const graph = { floorId: '2', nodes: new Map(), arcs: new Map() };
  rememberIndoorOrigin(origin, point, 1000);
  const initial = initialPosition();
  const state = { ...initial, status: 'ambiguous', steps: { ...initial.steps, observed: 2 } };
  recordTrackedIndoorOrigin(pkg, graph, state, 'active', 2000);
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '2', 2000), undefined);
  assert.equal(hasRecentIndoorContext(pkg, fix(42.00001, -71, 4, 2000), 2000), true);
  assert.equal(hasRecentIndoorContext(pkg, undefined, 121001), false);
});

test('an unavailable sensor does not leave a stale corridor estimate', () => {
  const graph = { floorId: '2', nodes: new Map(), arcs: new Map() };
  rememberIndoorOrigin(origin, point, 1000);
  recordTrackedIndoorOrigin(pkg, graph, initialPosition(), 'unavailable', 2000);
  assert.equal(getRecentIndoorOrigin(pkg, undefined, '2', 2000), undefined);
  assert.equal(hasRecentIndoorContext(pkg, undefined, 2000), true);
});

test('a fix far from the previous estimate but inside the building keeps context for a new GPS projection', () => {
  const local = (x, y) => fromLocal({ lat0: 42, lng0: -71 }, { x, y });
  const placement = { topLeft: local(0, 20), topRight: local(30, 20), bottomLeft: local(0, 0) };
  const inside = local(28, 10);
  const plan = { widthPx: 300, heightPx: 200, placement };
  const building = { ...pkg, floors: pkg.floors.map(floor => ({ ...floor, plan })) };
  rememberIndoorOrigin(origin, local(3, 10), 1000);
  const reading = fix(inside.lat, inside.lng, 4, 2000);
  assert.equal(getRecentIndoorOrigin(building, reading, '2', 2000), undefined);
  assert.equal(hasRecentIndoorContext(building, reading, 2000), true);
});

test('a fix clearly outside the building clears both the estimated position and building context', () => {
  const local = (x, y) => fromLocal({ lat0: 42, lng0: -71 }, { x, y });
  const placement = { topLeft: local(0, 20), topRight: local(30, 20), bottomLeft: local(0, 0) };
  const plan = { widthPx: 300, heightPx: 200, placement };
  const building = { ...pkg, floors: pkg.floors.map(floor => ({ ...floor, plan })) };
  rememberIndoorOrigin(origin, local(3, 10), 1000);
  const outside = local(60, 10);
  const reading = fix(outside.lat, outside.lng, 4, 2000);
  assert.equal(getRecentIndoorOrigin(building, reading, '2', 2000), undefined);
  assert.equal(hasRecentIndoorContext(building, undefined, 2000), false);
});
